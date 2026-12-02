import Stripe from "stripe";
import { appOrigin, type Env } from "./auth";

interface Customer {
  stripe_customer_id: string;
  checkout_generation: number;
  checkout_session_id: string | null;
  subscription_status: string | null;
}

interface User {
  id: string;
  email: string;
}

export class BillingPendingError extends Error {}

export function billingConfigured(env: Env) {
  return Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_PRICE_ID && env.STRIPE_WEBHOOK_SECRET);
}

function stripeConfig(env: Env) {
  const { STRIPE_SECRET_KEY, STRIPE_PRICE_ID, STRIPE_WEBHOOK_SECRET } = env;
  if (!STRIPE_SECRET_KEY || !STRIPE_PRICE_ID || !STRIPE_WEBHOOK_SECRET) {
    throw new Error("Stripe is not configured");
  }
  return {
    stripe: new Stripe(STRIPE_SECRET_KEY, {
      httpClient: Stripe.createFetchHttpClient(),
      maxNetworkRetries: 1,
      timeout: 8000,
    }),
    price: STRIPE_PRICE_ID,
    webhookSecret: STRIPE_WEBHOOK_SECRET,
    live: /^(sk|rk)_live_/.test(STRIPE_SECRET_KEY),
  };
}

function readCustomer(env: Env, userId: string) {
  return env.DB.prepare("SELECT * FROM billing_customers WHERE user_id = ?")
    .bind(userId).first<Customer>();
}

export function hasProAccess(status: string | null) {
  return status === "active" || status === "trialing";
}

export async function billingStatus(env: Env, userId: string) {
  const customer = await readCustomer(env, userId);
  const status = customer?.subscription_status ?? null;
  return { status, pro: hasProAccess(status), hasCustomer: Boolean(customer) };
}

async function getOrCreateCustomer(env: Env, stripe: Stripe, user: User) {
  const existing = await readCustomer(env, user.id);
  if (existing) return existing;

  const created = await stripe.customers.create(
    { email: user.email, metadata: { app_user_id: user.id } },
    { idempotencyKey: `customer:${user.id}` },
  );
  await env.DB.prepare(
    "INSERT INTO billing_customers(user_id, stripe_customer_id) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING",
  ).bind(user.id, created.id).run();
  const customer = await readCustomer(env, user.id);
  if (!customer) throw new Error("Missing Stripe customer mapping");
  return customer;
}

async function currentSubscription(stripe: Stripe, customer: string, price: string) {
  let outstanding: Stripe.Subscription | null = null;
  for await (const subscription of stripe.subscriptions.list({
    customer, price, status: "all", limit: 100,
  })) {
    if (hasProAccess(subscription.status)) return subscription;
    if (subscription.status !== "canceled" && subscription.status !== "incomplete_expired") {
      outstanding ??= subscription;
    }
  }
  return outstanding;
}

async function portalUrl(env: Env, stripe: Stripe, customerId: string) {
  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: `${appOrigin(env)}/`,
  });
  return session.url;
}

export async function startCheckout(env: Env, user: User) {
  const { stripe, price } = stripeConfig(env);
  const customer = await getOrCreateCustomer(env, stripe, user);
  const customerId = customer.stripe_customer_id;
  if (await currentSubscription(stripe, customerId, price)) {
    return portalUrl(env, stripe, customerId);
  }

  let generation = customer.checkout_generation;
  if (customer.checkout_session_id) {
    const previous = await stripe.checkout.sessions.retrieve(customer.checkout_session_id);
    if (previous.status === "open" && previous.url) return previous.url;

    // A completed Checkout can race subscription creation. Wait for its final
    // Stripe status before allowing another payment attempt for this customer.
    if (previous.status === "complete") {
      const subscription = previous.subscription;
      if (!subscription) throw new BillingPendingError("Checkout is still processing");
      const current = typeof subscription === "string"
        ? await stripe.subscriptions.retrieve(subscription)
        : subscription;
      if (current.status !== "canceled" && current.status !== "incomplete_expired") {
        return portalUrl(env, stripe, customerId);
      }
    }
    const changed = await env.DB.prepare(
      "UPDATE billing_customers SET checkout_generation = checkout_generation + 1, checkout_session_id = NULL " +
      "WHERE user_id = ? AND checkout_generation = ? AND checkout_session_id = ?",
    ).bind(user.id, generation, customer.checkout_session_id).run();
    if (changed.meta.changes !== 1) throw new BillingPendingError("Checkout changed. Please try again");
    generation++;
  }

  const origin = appOrigin(env);
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: customerId,
    client_reference_id: user.id,
    line_items: [{ price, quantity: 1 }],
    success_url: `${origin}/?checkout=complete`,
    cancel_url: `${origin}/`,
  }, { idempotencyKey: `checkout:${user.id}:${generation}` });
  if (!session.url) throw new BillingPendingError("Checkout is unavailable. Please try again");
  const saved = await env.DB.prepare(
    "UPDATE billing_customers SET checkout_session_id = ? WHERE user_id = ? AND checkout_generation = ?",
  ).bind(session.id, user.id, generation).run();
  if (saved.meta.changes !== 1) throw new BillingPendingError("Checkout changed. Please try again");
  return session.url;
}

export async function openPortal(env: Env, userId: string) {
  const customer = await readCustomer(env, userId);
  return customer ? portalUrl(env, stripeConfig(env).stripe, customer.stripe_customer_id) : null;
}

function eventCustomer(event: Stripe.Event) {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "invoice.paid":
    case "invoice.payment_failed": {
      const customer = event.data.object.customer;
      return typeof customer === "string" ? customer : customer?.id;
    }
    default:
      return undefined;
  }
}

export async function handleStripeWebhook(env: Env, body: string, signature: string) {
  if (!billingConfigured(env)) return new Response("Billing unavailable", { status: 503 });
  const { stripe, price, webhookSecret, live } = stripeConfig(env);
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      body, signature, webhookSecret, undefined, Stripe.createSubtleCryptoProvider(),
    );
  } catch {
    return new Response("Invalid Stripe signature", { status: 400 });
  }
  if (event.livemode !== live) return new Response("Unexpected Stripe mode", { status: 400 });

  const customerId = eventCustomer(event);
  if (!customerId) return new Response(null, { status: 204 });
  const seen = await env.DB.prepare("SELECT 1 FROM stripe_events WHERE id = ?").bind(event.id).first();
  if (seen) return new Response(null, { status: 204 });

  // Fetch canonical state rather than applying possibly out-of-order snapshots.
  // Fence overlapping fetches so an earlier one cannot overwrite a later one.
  const claim = await env.DB.prepare(
    "UPDATE billing_customers SET sync_revision = sync_revision + 1 " +
    "WHERE stripe_customer_id = ? RETURNING sync_revision",
  ).bind(customerId).first<{ sync_revision: number }>();
  if (!claim) return new Response(null, { status: 204 });
  const current = await currentSubscription(stripe, customerId, price);
  const [write] = await env.DB.batch([
    env.DB.prepare(
      "UPDATE billing_customers SET subscription_status = ?, stripe_subscription_id = ? " +
      "WHERE stripe_customer_id = ? AND sync_revision = ?",
    ).bind(current?.status ?? null, current?.id ?? null, customerId, claim.sync_revision),
    env.DB.prepare(
      "INSERT OR IGNORE INTO stripe_events(id) SELECT ? FROM billing_customers " +
      "WHERE stripe_customer_id = ? AND sync_revision = ?",
    ).bind(event.id, customerId, claim.sync_revision),
  ]);
  return write.meta.changes === 1
    ? new Response(null, { status: 204 })
    : new Response("Concurrent billing refresh. Retry this event.", { status: 503 });
}
