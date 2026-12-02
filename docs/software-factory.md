# Start with an app idea

The starter turns an idea into a reviewable Git patch. The dashboard submits the work to D1. A local Pi Durable runner picks it up, edits a worktree, and returns a patch and test results. Use the same process to improve the factory itself.

## Start the app

Use Node.js 24.22+ (24.x LTS), Bun, Git, and the Codex CLI with permission profiles. Pi Durable is installed by the lockfile. The launcher uses `codex sandbox` to isolate the test commands. This use of the Codex CLI requires no Codex sign-in.

Run these commands from a clone of the starter. Replace `you@example.com` with the address you want to sign in with. The hostname is a placeholder for this local run.

```sh
node bin/cf-saas.mjs init ../my-app --name my-app \
  --domain my-app.example.com --factory-owner you@example.com
cd ../my-app
bun install --frozen-lockfile
git init -b main
git add .
git commit -m "Start my app"
bun run db:local
bun run dev
```

Open [localhost:8787](http://localhost:8787). Sign in as the owner and use the code in the Wrangler terminal. Local work can run before creating a Cloudflare account or configuring Stripe.

## Connect your model

Open a second terminal in the generated app directory. This starts the upstream Pi provider's **Sign in with ChatGPT** consent flow.

```sh
bun run launch factory login
bun run launch factory auth-status
export FACTORY_URL=http://localhost:8787
node --env-file=.dev.vars bin/cf-saas.mjs factory doctor
node --env-file=.dev.vars bin/cf-saas.mjs factory work --watch
```

The runner stores ChatGPT credentials and refreshes them locally. Use `factory logout` to remove the local sign-in. Model usage depends on the consent, subscription, and workspace controls on your account. API-key mode is also available through `FACTORY_PI_AUTH=api-key` and `OPENAI_API_KEY` in the runner's shell. Select a supported chat model with `FACTORY_PI_MODEL`. The factory uses the existing runner token in `.dev.vars` to connect to the app. [Pi subscription setup](https://docs.pi.dev/latest/subscriptions) · [ChatGPT plan usage](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites)

`work` processes one attempt. `--watch` keeps looking for queued ideas. The runner verifies the app instance against `launch.json` before requesting work. Set `FACTORY_ENGINE=codex` to select Codex as the coding engine.

## Submit an idea

In **Software Factory**, enter an idea with enough detail to check the result. For example:

| Field | Example |
| --- | --- |
| Title | Build a personal reading list |
| What should change? | Let signed-in users save a title and URL, mark an item as read, and remove their own items. Reuse the starter's sign-in, UI, and D1 database. |
| How will you know it works? | Items survive refresh, two users see only their own lists, and the project's checks pass. |

Start with one workflow. Review the patch and tests in the task. You can leave a review note and queue another attempt. Each approved feature can become the starting commit for the next idea.

## Preview and accept

Replace `RUN_ID` with the value under the patch and choose a new directory outside the app checkout.

```sh
node --env-file=.dev.vars bin/cf-saas.mjs factory preview RUN_ID ../my-app-review
```

To run the preview, install the locked dependencies in its worktree and create its `.dev.vars` from the example. Generate a separate local auth secret, migrate the preview's local D1, and point `APP_URL` at its local port. If the original app is on 8787, use `bun run dev --port 8788` and `APP_URL=http://localhost:8788`.

Approve the result in the dashboard. In a clean checkout at the base commit shown on the patch:

```sh
node --env-file=.dev.vars bin/cf-saas.mjs factory stage RUN_ID
git diff --cached
git commit -m "Build the reading list"
```

Use `launch plan`, `launch apply`, and `launch verify` to deploy the committed app. When a patch changes the runner code, restart the runner from the new commit after review.

## Resume an interrupted attempt

D1 owns task state, runner leases, patch results, and approval. The local runner keeps the original worktree, Pi's SQLite checkpoints, and pending results in `~/.local/state/cf-saas-factory`. Set `FACTORY_STATE_DIR` to use another private directory outside the checkout. One local process holds the checkout's SQLite lock and one runner holds its D1 lease. The lease renews while the runner works.

Restart the runner from the same checkout and state directory. It reclaims its attempt and submits the same request ID to Pi. The owner can also start a fresh attempt once the old lease expires. This replaces the expired lease, so the old runner can no longer submit that attempt. A successful delivery removes its scratch worktree and keeps the local Pi session and result. Text writes use content digests so replay can recognize an edit it already applied.

The Pi agent has source-list, read, edit, and fixed-check tools. Checks run on a separate snapshot with network access disabled and runner state excluded. The browser can be closed while work continues. Turn the runner back on to recover after a machine restart.

## Connect a deployed app

Set `factoryOwnerEmail` in `launch.json`. Generate a production runner token with `openssl rand -hex 32`, supply it as `FACTORY_RUNNER_TOKEN` during `launch apply`, and use that token with the deployed `FACTORY_URL` on the owner’s runner. The launcher applies the D1 migrations, including the runner lease migration for existing apps.

The local factory login is for the owner's own runner. Offering ChatGPT plan usage to customers in a paid or remotely hosted product has a separate OpenAI access process. [OpenAI integration guidance](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt#usage-policy-and-terms)
