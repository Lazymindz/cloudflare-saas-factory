import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { appOrigin, createAuth, type Env } from "./auth";
import {
  BillingPendingError, billingConfigured, billingStatus, handleStripeWebhook, openPortal, startCheckout,
} from "./billing";
import { factoryOwner, factoryRunner, ownsFactory } from "./factory";

type App = { Bindings: Env; Variables: { user: { id: string; email: string } } };
const app = new Hono<App>();
const account = new Hono<App>();
const MAX_FILE_BYTES = 10 * 1024 * 1024;

app.use("/api/*", async (c, next) => {
  const origin = appOrigin(c.env);
  if (new URL(c.req.url).origin !== origin) {
    return c.json({ error: "Use the configured app URL." }, 400);
  }
  const needsOrigin = c.req.method !== "GET" && c.req.path !== "/api/stripe/webhook" &&
    !c.req.path.startsWith("/api/factory/runner/");
  if (needsOrigin && c.req.header("Origin") !== origin) {
    return c.json({ error: "Invalid request origin." }, 403);
  }
  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
});

app.get("/api/health", (c) => c.json({ ok: true }));

const authRequest = (c: Context<App>) => createAuth(c.env).handler(c.req.raw);
app.post("/api/auth/email-otp/send-verification-otp", bodyLimit({ maxSize: 4096 }), authRequest);
app.post("/api/auth/sign-in/email-otp", bodyLimit({ maxSize: 4096 }), authRequest);
app.post("/api/auth/sign-out", authRequest);

app.post("/api/stripe/webhook", bodyLimit({ maxSize: 1024 * 1024 }), async (c) => {
  const signature = c.req.header("Stripe-Signature");
  if (!signature) return c.text("Missing Stripe signature", 400);
  return handleStripeWebhook(c.env, await c.req.text(), signature);
});

app.route("/api/factory/runner", factoryRunner);

account.use("*", async (c, next) => {
  const session = await createAuth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!session?.user.emailVerified) return c.json({ error: "Sign in first." }, 401);
  c.set("user", { id: session.user.id, email: session.user.email });
  await next();
});

account.get("/account", async (c) => {
  const user = c.get("user");
  const billing = await billingStatus(c.env, user.id);
  return c.json({
    email: user.email,
    factoryEnabled: ownsFactory(c.env, user.email),
    billing: { ...billing, enabled: billingConfigured(c.env) },
  });
});

account.post("/billing/checkout", async (c) => {
  if (!billingConfigured(c.env)) return c.json({ error: "Stripe is not configured." }, 503);
  return c.json({ url: await startCheckout(c.env, c.get("user")) });
});

account.post("/billing/portal", async (c) => {
  if (!billingConfigured(c.env)) return c.json({ error: "Stripe is not configured." }, 503);
  const url = await openPortal(c.env, c.get("user").id);
  return url ? c.json({ url }) : c.json({ error: "Start a subscription first." }, 404);
});

account.get("/pro", async (c) => {
  const billing = await billingStatus(c.env, c.get("user").id);
  return billing.pro ? c.json({ pro: true }) : c.json({ error: "An active plan is required." }, 403);
});

function filePrefix(c: Context<App>) {
  return `users/${encodeURIComponent(c.get("user").id)}/`;
}

function fileKey(c: Context<App>) {
  const id = c.req.param("id");
  return id && /^[a-f0-9-]{36}$/.test(id) ? filePrefix(c) + id : undefined;
}

account.get("/files", async (c) => {
  const prefix = filePrefix(c);
  const list = await c.env.FILES.list({
    prefix, limit: 50, cursor: c.req.query("cursor"), include: ["customMetadata"],
  });
  return c.json({
    files: list.objects.map((entry) => ({
      id: entry.key.slice(prefix.length),
      name: entry.customMetadata?.name ?? "download",
      size: entry.size,
    })),
    cursor: list.truncated ? list.cursor : null,
  });
});

account.post("/files", bodyLimit({ maxSize: MAX_FILE_BYTES }), async (c) => {
  let name: string;
  try {
    name = decodeURIComponent(c.req.header("X-File-Name") ?? "").trim();
  } catch {
    return c.json({ error: "Invalid filename." }, 400);
  }
  if (!name || name.length > 200 || /[\u0000-\u001f\u007f/\\]/.test(name)) {
    return c.json({ error: "Use a filename between 1 and 200 characters." }, 400);
  }
  const body = await c.req.arrayBuffer();
  if (!body.byteLength || body.byteLength > MAX_FILE_BYTES) {
    return c.json({ error: "Choose a file from 1 byte to 10 MiB." }, 400);
  }
  const id = crypto.randomUUID();
  await c.env.FILES.put(filePrefix(c) + id, body, { customMetadata: { name } });
  return c.json({ id, name, size: body.byteLength }, 201);
});

account.get("/files/:id", async (c) => {
  const key = fileKey(c);
  const object = key ? await c.env.FILES.get(key) : null;
  if (!object) return c.json({ error: "File not found." }, 404);
  const name = encodeURIComponent(object.customMetadata?.name ?? "download")
    .replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return new Response(object.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${name}`,
    },
  });
});

account.delete("/files/:id", async (c) => {
  const key = fileKey(c);
  if (!key) return c.json({ error: "File not found." }, 404);
  await c.env.FILES.delete(key);
  return c.body(null, 204);
});

account.route("/factory", factoryOwner);
app.route("/api", account);
app.notFound((c) => c.json({ error: "Not found." }, 404));
app.onError((error, c) => {
  if (error instanceof BillingPendingError) return c.json({ error: error.message }, 409);
  console.error(`${c.req.method} ${c.req.path} failed`, error.name);
  return c.json({ error: "Something went wrong. Try again." }, 500);
});

export default app;
