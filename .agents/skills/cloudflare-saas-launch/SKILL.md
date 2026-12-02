---
name: cloudflare-saas-launch
description: Launch or redeploy an app built from this Cloudflare SaaS starter. Covers scaffolding, Cloudflare Registrar quotes and approved purchases, D1 and R2, sender and Worker setup, Stripe configuration, and live verification. Use for this starter and apps initialized from it.
---

# Launch a Cloudflare SaaS app

Use `node bin/cf-saas.mjs --help` from the starter or generated app, or use the installed `cf-saas` binary. [Agent launch runbook](../../../docs/agent-launch.md) has operator setup and recovery details.

Run domain and launch commands from a project directory after `bun install --frozen-lockfile`. The launcher uses the pinned `cf` for Cloudflare resource operations and Wrangler for migrations and deployment. For an ad hoc account check, use `bun run cf cli search` with a generic task description, then inspect the command with `bun run cf schema`. Keep app names, domains, IDs, and credentials out of discovery queries.

1. Determine the app's intended hostname, sender, Cloudflare account, and whether billing is part of this launch. If a domain is already owned, use its active Cloudflare zone. If a new registration is requested, run `domain quote`, show the exact domain, one-year price and renewal price, and get authorization for that purchase before `domain buy --confirm`. The hash identifies the quote. It does not convey permission. After submission, use `domain status`. On an ambiguous response, check status and the dashboard before retrying.
2. Use `init` for a new app, then work from its folder. Keep `launch.json` in source control and put credential values in the operator's environment or password manager. Read settings and secret names only. The local `.dev.vars` uses separate dev credentials.
3. Install the locked dependencies and run `check`. For Stripe, use sandbox resources and the exact webhook URL in the runbook. Supply only the requested secrets by environment variable. Generate a fresh `plan` for the right account and hostname. When the requested deployment is authorized, apply its confirmation. A fresh plan is needed after source changes, resource drift, or partial provisioning. Avoid overriding an existing site or moving data during a new app launch.
4. Run `verify` after DNS and TLS settle. Treat this as a public health probe. Mark login and billing verified only after the corresponding email and sandbox flows were completed. For a launch with the factory enabled, run `factory doctor` from the app checkout and follow the [factory runbook](../../../docs/software-factory.md). Report pending setup or verification with its exact status.
