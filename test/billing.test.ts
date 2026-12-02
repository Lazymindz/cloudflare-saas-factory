import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import Stripe from "stripe";
import type { Env } from "../src/auth";
import { billingStatus, handleStripeWebhook, startCheckout } from "../src/billing";

let sqlite: Database;
let env: Env;
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined;
const user = { id: "starter-test-user", email: "billing@example.test" };
const webhookSecret = "whsec_starter_test";
const migrations = await Promise.all([
  Bun.file(new URL("../migrations/0001_auth.sql", import.meta.url)).text(),
  Bun.file(new URL("../migrations/0002_billing.sql", import.meta.url)).text(),
]);

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const sql of migrations) sqlite.exec(sql);
  sqlite.query(
    'INSERT INTO "user"(id, email, name, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
  ).run(user.id, user.email, "Billing Test");

  // This fixture exercises the same SQLite statements D1 runs. Provider calls
  // are intercepted at Stripe's fetch client, before leaving the process.
  const db = {
    prepare(sql: string) {
      return {
        bind(...params: (string | number | null)[]) {
          return {
            async first() { return sqlite.query(sql).get(...params); },
            run() { return { meta: { changes: sqlite.query(sql).run(...params).changes } }; },
          };
        },
      };
    },
    async batch(statements: { run: () => unknown }[]) {
      return sqlite.transaction(() => statements.map((statement) => statement.run()))();
    },
  };
  env = {
    APP_URL: "http://localhost:8787",
    DB: db as unknown as D1Database,
    FILES: undefined as unknown as R2Bucket,
    STRIPE_SECRET_KEY: "sk_test_starter",
    STRIPE_PRICE_ID: "price_starter",
    STRIPE_WEBHOOK_SECRET: webhookSecret,
  };
});

afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
  sqlite.close();
});

function mockProvider(handler: (...args: Parameters<typeof fetch>) => Promise<Response>) {
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(handler, { preconnect: fetch.preconnect }),
  );
  return fetchSpy;
}

async function sendEvent(id: string, type: string, options: { live?: boolean; secret?: string } = {}) {
  const body = JSON.stringify({
    id, type, object: "event", livemode: options.live ?? false,
    data: { object: { id: "sub_starter", customer: "cus_starter", status: "active" } },
  });
  const header = await Stripe.webhooks.generateTestHeaderStringAsync({
    payload: body, secret: options.secret ?? webhookSecret,
  });
  return handleStripeWebhook(env, body, header);
}

function subscriptions(status?: string) {
  return Response.json({
    object: "list", url: "/v1/subscriptions", has_more: false,
    data: status ? [{ id: "sub_starter", object: "subscription", status }] : [],
  });
}

test("webhooks verify signatures, deduplicate, and use current subscription state", async () => {
  sqlite.query("INSERT INTO billing_customers(user_id, stripe_customer_id) VALUES (?, ?)").run(user.id, "cus_starter");
  let status = "active";
  const requests = mockProvider(async () => subscriptions(status));

  expect((await sendEvent("evt_invalid", "customer.subscription.updated", { secret: "wrong" })).status).toBe(400);
  expect((await sendEvent("evt_live", "customer.subscription.updated", { live: true })).status).toBe(400);
  expect(requests).not.toHaveBeenCalled();

  expect((await sendEvent("evt_active", "customer.subscription.updated")).status).toBe(204);
  expect((await billingStatus(env, user.id)).pro).toBe(true);
  expect((await sendEvent("evt_active", "customer.subscription.updated")).status).toBe(204);
  expect(requests).toHaveBeenCalledTimes(1);

  status = "canceled";
  expect((await sendEvent("evt_cancel", "customer.subscription.deleted")).status).toBe(204);
  expect((await sendEvent("evt_delayed", "customer.subscription.updated")).status).toBe(204);
  expect(await billingStatus(env, user.id)).toEqual({ status: null, pro: false, hasCustomer: true });
});

test("checkout records one customer and reuses an open session", async () => {
  const checkout = { id: "cs_starter", status: "open", url: "https://checkout.stripe.com/starter" };
  const requests = mockProvider(async (request, init) => {
    const path = new URL(String(request)).pathname;
    switch (path) {
      case "/v1/customers":
        return Response.json({ id: "cus_starter" });
      case "/v1/subscriptions":
        return subscriptions();
      case "/v1/checkout/sessions":
        expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(`checkout:${user.id}:0`);
        return Response.json(checkout);
      case "/v1/checkout/sessions/cs_starter":
        return Response.json(checkout);
      default:
        throw new Error(`Unexpected Stripe request to ${path}`);
    }
  });

  expect(await startCheckout(env, user)).toBe(checkout.url);
  expect(await startCheckout(env, user)).toBe(checkout.url);
  const calls = requests.mock.calls.map(([request]) => new URL(String(request)).pathname);
  expect(calls.filter((path) => path === "/v1/customers")).toHaveLength(1);
  expect(calls.filter((path) => path === "/v1/checkout/sessions")).toHaveLength(1);
});
