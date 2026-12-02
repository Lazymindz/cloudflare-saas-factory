import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { domainName, fingerprint, inspectResources } from "./cloudflare.mjs";

const CONFIG = "wrangler.launch.json";
const STRIPE_SECRETS = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"];
const FACTORY_SECRET = "FACTORY_RUNNER_TOKEN";

export function factoryOwnerAddress(value) {
  if (value == null) return null;
  if (typeof value !== "string" || value.length > 254 ||
      !/^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value)) {
    throw new Error("Use a valid factory owner email address.");
  }
  domainName(value.split("@")[1]);
  return value.toLowerCase();
}

export async function readProject(directory) {
  const spec = JSON.parse(await readFile(join(directory, "launch.json"), "utf8"));
  if (!/^[a-z][a-z0-9-]{0,29}$/.test(spec.name ?? "") ||
      !/[a-z0-9]$/.test(spec.name) || !/^[0-9a-f]{8}$/.test(spec.instance ?? "")) {
    throw new Error("Invalid project name or instance in launch.json. Use cf-saas init to create the manifest.");
  }
  if (spec.accountId !== null && !/^[0-9a-f]{32}$/.test(spec.accountId ?? "")) {
    throw new Error("launch.json accountId must be null or a Cloudflare account ID.");
  }
  const hostname = domainName(spec.hostname);
  const [local, sender, ...extra] = (spec.emailFrom ?? "").split("@");
  if (!/^[a-zA-Z0-9._+-]+$/.test(local) || !sender || extra.length) {
    throw new Error("Set emailFrom in launch.json to a verified sender address.");
  }
  const emailFrom = `${local}@${domainName(sender)}`;
  if (spec.stripePrice !== null && !/^price_[A-Za-z0-9]+$/.test(spec.stripePrice ?? "")) {
    throw new Error("launch.json stripePrice must be null or a Stripe price ID.");
  }
  const factoryOwnerEmail = factoryOwnerAddress(spec.factoryOwnerEmail);
  const id = `${spec.name}-${spec.instance}`;
  return {
    name: spec.name,
    instance: spec.instance,
    accountId: spec.accountId,
    hostname,
    emailFrom,
    stripePrice: spec.stripePrice,
    factoryOwnerEmail,
    names: { worker: id, database: `${id}-db`, bucket: `${id}-files` },
  };
}

async function revisionOf(directory) {
  async function entries(path) {
    const stat = await readdir(path, { withFileTypes: true });
    const result = [];
    for (const item of stat.sort((a, b) => a.name.localeCompare(b.name))) {
      const child = join(path, item.name);
      if (item.isSymbolicLink()) throw new Error(`Launch inputs cannot include symlinks: ${relative(directory, child)}`);
      if (item.isDirectory()) result.push(...await entries(child));
      if (item.isFile()) result.push(child);
    }
    return result;
  }
  const paths = ["package.json", "bun.lock", "wrangler.jsonc", "tsconfig.json"].map((name) => join(directory, name));
  for (const folder of ["bin", "migrations", "public", "src"]) paths.push(...await entries(join(directory, folder)));
  return fingerprint(await Promise.all(paths.map(async (path) => [
    relative(directory, path),
    createHash("sha256").update(await readFile(path)).digest("hex"),
  ])));
}

export async function launchPlan(directory, project, api, env = process.env) {
  if (project.accountId && project.accountId !== api.accountId) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID does not match the project account in launch.json.");
  }
  const [state, revision] = await Promise.all([inspectResources(api, project), revisionOf(directory)]);
  const supplied = Object.fromEntries(STRIPE_SECRETS.filter((key) => env[key]).map((key) => [key, true]));
  const missing = project.stripePrice
    ? STRIPE_SECRETS.filter((key) => !supplied[key] && !state.secretNames.includes(key))
    : [];
  if (project.stripePrice && ((env.STRIPE_SECRET_KEY && !/^(?:sk|rk)_(?:test|live)_/.test(env.STRIPE_SECRET_KEY)) ||
      (env.STRIPE_WEBHOOK_SECRET && !/^whsec_/.test(env.STRIPE_WEBHOOK_SECRET)))) {
    throw new Error("Check the Stripe API key and webhook signing secret in your environment.");
  }
  const factoryTokenProvided = Boolean(project.factoryOwnerEmail && env[FACTORY_SECRET]);
  if (factoryTokenProvided && !/^[a-f0-9]{64}$/.test(env[FACTORY_SECRET])) {
    throw new Error("FACTORY_RUNNER_TOKEN must be 64 lowercase hex characters. Generate it with openssl rand -hex 32.");
  }
  const missingFactoryToken = Boolean(project.factoryOwnerEmail && !factoryTokenProvided && !state.secretNames.includes(FACTORY_SECRET));
  const spec = {
    accountId: api.accountId,
    project,
    revision,
    state,
    stripeSecretsProvided: Object.keys(supplied),
    factoryTokenProvided,
  };
  return {
    ...spec,
    actions: {
      database: state.databaseId ? "reuse and apply pending migrations" : "create and apply migrations",
      bucket: state.bucketExists ? "reuse" : "create",
      mail: state.mailEnabled ? "reuse sender domain" : "enable sending for the sender domain",
      worker: state.secretNames.includes("BETTER_AUTH_SECRET") ? "deploy and preserve the auth secret" : "deploy and create an auth secret",
      customDomain: state.domainAttached ? "keep" : "attach",
      stripe: project.stripePrice ? "configure the existing Stripe price and supplied secrets" : "leave billing inactive",
      factory: project.factoryOwnerEmail ? "enable Software Factory for the configured owner" : "leave Software Factory inactive",
    },
    missingStripeSecrets: missing,
    missingFactoryToken,
    confirmation: fingerprint(spec),
  };
}

function runIn(directory, env, command, args) {
  const result = spawnSync(command, args, {
    cwd: directory, env, stdio: ["ignore", "inherit", "inherit"], shell: false,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 2).join(" ")} failed.`);
}

function localEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(?:CLOUDFLARE_|CF_API_|STRIPE_|FACTORY_|BETTER_AUTH_SECRET$|OPENAI_API_KEY$|CODEX_API_KEY$)/.test(key)));
}

export function localCheck(directory, env = process.env, run = runIn) {
  const clean = localEnvironment(env);
  run(directory, clean, "bun", ["run", "typecheck"]);
  run(directory, clean, "bun", ["test"]);
}

async function productionConfig(directory, project, api) {
  const { parse, printParseErrorCode } = await import("jsonc-parser");
  const errors = [];
  const base = parse(await readFile(join(directory, "wrangler.jsonc"), "utf8"), errors, { allowTrailingComma: true });
  if (errors.length) throw new Error(`Invalid wrangler.jsonc: ${printParseErrorCode(errors[0].error)}.`);
  if (base.account_id && base.account_id !== api.accountId) {
    throw new Error("wrangler.jsonc belongs to a different Cloudflare account.");
  }
  if (base.routes?.length || base.route || base.env) {
    throw new Error("Keep remote routes and environments out of the base config for this launcher. Use one launch project per environment.");
  }
  const db = base.d1_databases?.find(({ binding }) => binding === "DB");
  const bucket = base.r2_buckets?.find(({ binding }) => binding === "FILES");
  if (!db || !bucket) throw new Error("wrangler.jsonc needs the starter's DB and FILES bindings.");
  db.database_name = project.names.database;
  bucket.bucket_name = project.names.bucket;
  const vars = { ...base.vars, APP_URL: `https://${project.hostname}`, MAIL_FROM: project.emailFrom };
  delete vars.LOCAL_EMAIL_LOG;
  delete vars.STRIPE_PRICE_ID;
  delete vars.FACTORY_OWNER_EMAIL;
  delete vars.FACTORY_INSTANCE;
  if (project.stripePrice) vars.STRIPE_PRICE_ID = project.stripePrice;
  if (project.factoryOwnerEmail) {
    vars.FACTORY_OWNER_EMAIL = project.factoryOwnerEmail;
    vars.FACTORY_INSTANCE = project.instance;
  }
  const mail = (base.send_email ?? []).filter(({ name }) => name !== "EMAIL");
  return {
    db,
    config: {
      ...base,
      name: project.names.worker,
      account_id: api.accountId,
      workers_dev: false,
      preview_urls: false,
      routes: [{ pattern: project.hostname, custom_domain: true }],
      vars,
      send_email: [...mail, { name: "EMAIL", allowed_sender_addresses: [project.emailFrom] }],
    },
  };
}

export async function applyLaunch(directory, project, api, confirmation, env = process.env, run = runIn) {
  if (!confirmation) throw new Error("Run plan, review the changes, then pass its confirmation to apply.");
  const plan = await launchPlan(directory, project, api, env);
  if (plan.confirmation !== confirmation) throw new Error("Plan changed. Run plan again before applying.");
  if (plan.missingStripeSecrets.length) {
    throw new Error(`Supply these Stripe secrets in your environment: ${plan.missingStripeSecrets.join(", ")}.`);
  }
  if (plan.missingFactoryToken) throw new Error("Supply FACTORY_RUNNER_TOKEN in your environment to enable the factory.");
  const { config, db } = await productionConfig(directory, project, api);
  localCheck(directory, env, run);
  const current = await launchPlan(directory, await readProject(directory), api, env);
  if (current.confirmation !== confirmation) throw new Error("Plan changed during local checks. Run plan again.");

  if (project.accountId === null) {
    const { names, ...spec } = project;
    await writeFile(join(directory, "launch.json"), JSON.stringify({ ...spec, accountId: api.accountId }, null, 2) + "\n");
  }
  const state = plan.state;
  let databaseId = state.databaseId;
  if (!databaseId) {
    const created = await api.cf(["d1", "create", "--name", project.names.database]);
    databaseId = created?.uuid;
    if (!databaseId) throw new Error("The D1 create response did not include an ID. Run plan again.");
  }
  if (!state.bucketExists) {
    await api.cf(["r2", "buckets", "create", "--name", project.names.bucket]);
  }
  if (!state.mailEnabled) {
    const sender = await api.cf(["email-sending", "subdomains", "create", "--zone", state.mailZone.id, "--name", state.emailDomain]);
    if (!sender?.enabled) throw new Error("Cloudflare has not enabled the sending domain. Check Email Sending, then run plan again.");
  }

  db.database_id = databaseId;
  await writeFile(join(directory, CONFIG), JSON.stringify(config, null, 2) + "\n");
  const secrets = {};
  if (!state.secretNames.includes("BETTER_AUTH_SECRET")) {
    secrets.BETTER_AUTH_SECRET = randomBytes(32).toString("hex");
  }
  for (const key of plan.stripeSecretsProvided) {
    if (project.stripePrice) secrets[key] = env[key];
  }
  if (plan.factoryTokenProvided) secrets[FACTORY_SECRET] = env[FACTORY_SECRET];
  const temporary = await mkdtemp(join(tmpdir(), "cf-saas-secrets-"));
  try {
    // Only a temporary, owner-readable file reaches Wrangler. A later deploy
    // preserves existing secrets that are absent from this file.
    const path = join(temporary, "secrets.json");
    const remote = { ...localEnvironment(env), CLOUDFLARE_ACCOUNT_ID: api.accountId, CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN };
    const wrangler = join(directory, "node_modules", "wrangler", "bin", "wrangler.js");
    run(directory, remote, process.execPath, [wrangler, "d1", "migrations", "apply", "DB", "--remote", "--config", CONFIG]);
    const args = [wrangler, "deploy", "--config", CONFIG];
    if (Object.keys(secrets).length) {
      await writeFile(path, JSON.stringify(secrets), { mode: 0o600 });
      args.push("--secrets-file", path);
    }
    run(directory, remote, process.execPath, args);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return { url: `https://${project.hostname}`, verify: "Run cf-saas verify after DNS and TLS are ready." };
}

export async function verifyLaunch(project, request = fetch) {
  const origin = `https://${project.hostname}`;
  const options = { redirect: "error", signal: AbortSignal.timeout(12_000) };
  const [home, health] = await Promise.all([
    request(origin, options),
    request(`${origin}/api/health`, options),
  ]);
  const healthy = health.ok && (await health.json()).ok === true;
  await home.body?.cancel();
  if (!home.ok || !healthy) throw new Error(`App probe failed at ${origin} (home ${home.status}, health ${health.status}).`);
  return {
    url: origin,
    homepage: "passed",
    health: "passed",
    finalChecks: ["Receive an email code and sign in.", ...(project.stripePrice ? ["Complete a Stripe sandbox checkout and verify Pro access."] : [])],
  };
}
