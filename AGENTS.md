# Agents

This starter is a Cloudflare Worker with a Hono API, static assets, D1, and R2. The optional Software Factory runs Pi Durable on a separate local process.

## Start here

- Install the lockfile with `bun install --frozen-lockfile`. Run `bun run launch check` to type-check and test.
- Use `cf-saas init` to scaffold a new app with its own launch manifest and local auth secret. For local development, apply D1 migrations with `bun run db:local` and start Wrangler with `bun run dev`. See the [README](README.md).

## Make changes

- UI lives in `public/`. API routes live in `src/index.ts`. Scope private D1 and R2 operations to the verified user.
- Add numbered files in `migrations/` for database changes and keep applied migrations intact. Use the server-side billing entitlement for paid features.
- Factory tasks, runner leases, and approvals live in D1. The Pi session, credentials, and worktree state live outside the checkout. Keep the runner's tools scoped to source edits and fixed checks. Use the [factory runbook](docs/software-factory.md) for testing the review and restart flows.

## Credentials and deployment

- Use blank values or obvious placeholders in tracked examples. Keep real credentials in the operator's environment, local ignored configuration, or the provider's secret store. Refer to credentials by name in output.
- Use the [launch skill](.agents/skills/cloudflare-saas-launch/SKILL.md) and [runbook](docs/agent-launch.md) for domain registration and deployment. Review a fresh `launch plan` before applying it to the target account.
- Diagnose resources with the pinned `cf` CLI. Use Wrangler for D1 migrations and Worker deployments.
