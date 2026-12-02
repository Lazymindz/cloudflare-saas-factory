# Cloudflare SaaS Software Factory

A reusable starting point for one new app. It runs on one Cloudflare Worker with D1 and R2. The example workspace includes email sign-in, a private file list, and Stripe subscription controls. Fork the folder, name the app, and build your product inside it.

| Capability | Implementation |
| --- | --- |
| Sign-in | Better Auth email codes with D1-backed sessions and rate limits |
| Database | D1 SQL migrations for auth, billing, and webhook receipts |
| Billing | Stripe Checkout and Customer Portal for one recurring price, with a server-side Pro entitlement |
| Email | Cloudflare Email Sending in deployed environments and a local console sink |
| Files | R2 uploads, downloads, and deletion scoped to the signed-in account |
| App | Hono and TypeScript on Workers, with HTML, CSS, and JavaScript served through Static Assets |
| Software Factory | Pi Durable runner with restart recovery, Git worktrees, test results, and owner approval |

## Launch with an agent

Run `node bin/cf-saas.mjs --help` for the packaged CLI. It scaffolds a new app with its own launch manifest and skill, gets Cloudflare domain quotes, and supports separately confirmed registration and deployment. It uses the pinned Cloudflare `cf` CLI for resource provisioning and Wrangler for migrations and deployment. The [agent launch runbook](docs/agent-launch.md) covers Cloudflare credentials, Stripe setup, and resuming a partial launch.

## Run locally

Use Node.js 24.22+ (24.x LTS) for the launch tools and Bun for dependencies and tests.

```sh
bun install --frozen-lockfile
cp .dev.vars.example .dev.vars
openssl rand -hex 32
```

Set `BETTER_AUTH_SECRET` in `.dev.vars` to the generated value. Then run:

```sh
bun run db:local
bun run dev
```

Open `http://localhost:8787`, enter an email, and use the six-digit code printed in the Wrangler terminal. The local email sink only runs with `LOCAL_EMAIL_LOG=true` on a loopback hostname. The database and bucket are emulated locally.

```sh
bun run typecheck
bun test
```

## Build the app with its Software Factory

Start from a clone with Node.js 24.22+ (24.x LTS), Bun, Git, and the Codex CLI for local check isolation. Initialize an app with `--factory-owner you@example.com`, start Wrangler locally, and sign the Pi Durable runner in through your ChatGPT account. Then describe an app idea in the dashboard. Pi writes a patch and hands it back with checks for you to review. Use the same loop to improve the factory. [Start with an app idea](docs/software-factory.md#start-with-an-app-idea)

## Deploy an app

For a new app, generate its launch manifest from the starter directory.

```sh
node bin/cf-saas.mjs init ../notes --name notes --domain notes.example.com --email-from sign-in@mg.example.com
cd ../notes
bun install --frozen-lockfile
```

Use a hostname in an active Cloudflare zone and supply a scoped `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` through the environment. If you need a new domain, follow the Registrar steps in the [agent launch runbook](docs/agent-launch.md#domain-and-account). From the app directory, review the plan and pass its confirmation to apply.

```sh
bun run launch plan
bun run launch apply --confirm APPROVED_PLAN_HASH
bun run launch verify
```

The launcher provisions D1, R2, and the email sender and deploys the Worker at the custom domain. Try signing in after DNS and TLS are ready. Cloudflare requires Workers Paid to send to arbitrary recipients. [Email Sending setup](https://developers.cloudflare.com/email-service/get-started/send-emails/)

## Connect Stripe

Start in a Stripe sandbox. Create a product with a recurring price and configure the Customer Portal in Stripe. Add a **webhook endpoint for snapshot events** at `<APP_URL>/api/stripe/webhook`. Subscribe to:

- `checkout.session.completed` and `checkout.session.async_payment_succeeded`
- `customer.subscription.created`, `customer.subscription.updated`, and `customer.subscription.deleted`
- `invoice.paid` and `invoice.payment_failed`

Set `stripePrice` in the app's `launch.json`. Supply `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` through the shell environment, then run a new `launch plan` and apply it. The launcher passes the two values to Wrangler as Worker secrets.

You can also set these three Stripe values in `.dev.vars` with sandbox credentials and forward events from the Stripe CLI:

```sh
stripe listen --forward-to localhost:8787/api/stripe/webhook
```

For CLI forwarding, use the signing secret that `stripe listen` prints. Leave the Stripe values blank to use auth and files with billing disabled. Checkout and Portal use the project's Stripe account. Use separate D1, R2, email configuration, auth secret, and Stripe sandbox credentials for staging.

Test one complete flow before going live. Sign in, use the upgrade button, pay in the sandbox, wait for Pro, and then cancel in the portal. If cancellation is set to the end of the billing period, access lasts until Stripe changes the subscription status. [Stripe test environments](https://docs.stripe.com/testing-use-cases) · [Checkout fulfillment](https://docs.stripe.com/checkout/fulfillment.md?ui=full-page)

## Build your app

- Add pages or replace the example UI in `public/`. The UI uses same-origin requests to the Worker API.
- Add your own application tables as new migrations. Keep the shipped migrations once they have been applied.
- Attach authenticated routes to the `account` router in `src/index.ts`. It provides a verified user ID. Use that ID to scope reads and writes.
- Use the entitlement check in `GET /api/pro` as the pattern for gating a paid feature. Stripe events update the D1 state, with `active` and `trialing` granting Pro. The browser's return from Checkout only prompts a status refresh.
- Each one-time code expires after five minutes. Files are private to their owner and limited to 10 MiB per upload. Add project-specific storage quotas if you expect public sign-ups or significant upload volume.

## Attributions

- Tiffin inspired the `cf-saas` CLI, the pairing of reusable app templates with managed services, and the plan-and-apply deployment workflow. [Tiffin on GitHub](https://github.com/shiptiffin/tiffin)
- IndyDevDan (`disler`) inspired the Tiny Software Factory approach. The agent works through queued tasks in the background and brings the changes back to the owner for review. [Tiny Software Factories talk](https://www.youtube.com/watch?v=1v7ldJiyH-Y)

## Source

- [Better Auth email OTP](https://better-auth.com/docs/plugins/email-otp) and [its D1 integration](https://better-auth.com/docs/concepts/database#example-cloudflare-d1)
- [Cloudflare Worker Static Assets](https://developers.cloudflare.com/workers/static-assets/) and [R2 bindings](https://developers.cloudflare.com/r2/api/workers/workers-api-usage/)
- [Stripe webhook delivery, signatures, and retries](https://docs.stripe.com/webhooks)
