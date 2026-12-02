import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const API_URL = "https://api.cloudflare.com/client/v4";

export function fingerprint(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function domainName(value) {
  const name = value?.toLowerCase().replace(/\.$/, "");
  const label = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
  if (typeof name !== "string" || name.length > 253 ||
      !new RegExp(`^(?:${label}\\.)+${label}$`).test(name) ||
      /^\d+$/.test(name.split(".").at(-1))) {
    throw new Error("Enter a hostname such as app.example.com.");
  }
  return name;
}

export function cloudflare(directory, env = process.env, run = execFileAsync, request = fetch) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  if (!/^[0-9a-f]{32}$/.test(accountId ?? "") || !token) {
    throw new Error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in your environment.");
  }
  const account = `/accounts/${accountId}`;
  const executable = join(directory, "node_modules", "cf", "bin", "cf");
  const cliEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(?:CLOUDFLARE_|CF_|STRIPE_|FACTORY_|BETTER_AUTH_SECRET$|OPENAI_API_KEY$|CODEX_API_KEY$|DEBUG$)/.test(key)));
  Object.assign(cliEnv, {
    CLOUDFLARE_ACCOUNT_ID: accountId,
    CLOUDFLARE_API_TOKEN: token,
    CLOUDFLARE_API_BASE_URL: API_URL,
    CLOUDFLARE_COMPLIANCE_REGION: "public",
    CI: "true",
    NO_COLOR: "1",
    DO_NOT_TRACK: "1",
  });

  async function cf(args, { missing = false } = {}) {
    const command = `cf ${args.join(" ")}`;
    let stdout;
    try {
      ({ stdout } = await run(process.execPath, [executable, ...args, "--quiet"], {
        cwd: directory,
        env: cliEnv,
        encoding: "utf8",
        timeout: 20_000,
        maxBuffer: 4 * 1024 * 1024,
      }));
    } catch (error) {
      const stderr = error.stderr?.trim() ?? "";
      // The pinned CLI renders HTTP failures on stderr and leaves stdout empty.
      if (missing && !error.killed && /^│ 404\b[^\n]* · HTTP \//m.test(stderr)) return null;
      if (stderr.includes("Cannot find module") && stderr.includes(executable)) {
        throw new Error("Install the starter dependencies with bun install --frozen-lockfile.");
      }
      throw new Error(`${command} failed: ${stderr || (error.killed ? "request timed out" : error.message)}`);
    }
    try {
      const result = JSON.parse(stdout);
      if (result === null) throw new Error("Missing result");
      return result;
    } catch {
      throw new Error(`${command} did not return a JSON result.`);
    }
  }

  // Keep direct calls for Worker Custom Domain inspection and confirmed Registrar submission.
  async function rest(path, { body, headers = {} } = {}) {
    const response = await request(`${API_URL}${account}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    const data = await response.json();
    if (!response.ok || data.success !== true) {
      const detail = data.errors?.map(({ code, message }) => `${code} ${message}`).join(", ");
      throw new Error(`Cloudflare ${response.status} for ${path.split("?")[0]}${detail ? `: ${detail}` : ""}`);
    }
    return data.result;
  }

  async function zoneFor(host) {
    const labels = host.split(".");
    for (let offset = 0; offset < labels.length - 1; offset++) {
      const name = labels.slice(offset).join(".");
      const zones = await cf(["zones", "list", "--name", name, "--account-id", accountId]);
      const zone = zones.find((item) => item.name === name);
      if (zone?.status === "active") return { id: zone.id, name };
      if (zone) throw new Error(`Activate the Cloudflare DNS zone ${name} before launching.`);
    }
    throw new Error(`Add an active Cloudflare DNS zone for ${host} to the selected account.`);
  }

  return { accountId, cf, rest, zoneFor };
}

export async function domainQuote(api, domain) {
  const outcome = await api.cf(["registrar", "registrations", "check", domain]);
  const result = outcome?.domains?.find((item) => item.name === domain);
  if (!result) throw new Error(`Cloudflare returned no quote for ${domain}.`);
  if (!result.registrable || result.tier !== "standard") {
    return { domain, registrable: false, reason: result.reason ?? `tier_${result.tier}` };
  }
  const pricing = result.pricing;
  if (!pricing || !/^[A-Z]{3}$/.test(pricing.currency) ||
      ![pricing.registration_cost, pricing.renewal_cost].every((cost) => /^\d+(?:\.\d+)?$/.test(cost))) {
    throw new Error("Cloudflare returned incomplete pricing. Check the Registrar dashboard.");
  }
  const quote = {
    accountId: api.accountId,
    domain,
    registrable: true,
    currency: pricing.currency,
    firstYear: pricing.registration_cost,
    renewalPerYear: pricing.renewal_cost,
    years: 1,
    autoRenew: false,
  };
  return { ...quote, confirmation: fingerprint(quote) };
}

export async function domainStatus(api, domain) {
  const status = await api.cf(["registrar", "registrations", "get-registration-status", domain], { missing: true });
  return status ? registrationSummary(domain, status) : { domain, state: "not_found" };
}

function registrationSummary(domain, result) {
  return {
    domain,
    state: result.state,
    completed: result.completed,
    errorCode: result.error?.code,
    expiresAt: result.context?.registration?.expires_at,
  };
}

export async function buyDomain(api, domain, confirmation) {
  if (!confirmation) throw new Error("Run domain quote and confirm the domain and prices before buying.");
  const status = await domainStatus(api, domain);
  if (status.state !== "not_found") return status;
  const quote = await domainQuote(api, domain);
  if (!quote.confirmation || quote.confirmation !== confirmation) {
    throw new Error("The approved quote does not match current pricing or availability. Run domain quote again.");
  }
  try {
    const result = await api.rest("/registrar/registrations", {
      body: { domain_name: domain, years: quote.years, auto_renew: quote.autoRenew },
      headers: { Prefer: "respond-async" },
    });
    return registrationSummary(domain, result);
  } catch (error) {
    throw new Error(`Registration did not return a usable result. Check domain status and the Registrar dashboard before retrying. ${error.message}`);
  }
}

export async function inspectResources(api, project) {
  const { names, hostname, emailFrom } = project;
  const emailDomain = emailFrom.split("@").at(-1);
  const [zone, mailZone, databases, bucket, domains, secrets] = await Promise.all([
    api.zoneFor(hostname),
    api.zoneFor(emailDomain),
    api.cf(["d1", "list", "--name", names.database, "--per-page", "100"]),
    api.cf(["r2", "buckets", "get", names.bucket], { missing: true }),
    api.rest(`/workers/domains?${new URLSearchParams({ hostname })}`),
    api.cf(["workers", "secrets", "list", "--worker", names.worker], { missing: true }),
  ]);
  const attached = domains.find((entry) => entry.hostname === hostname);
  if (attached && (attached.service !== names.worker ||
      ![undefined, null, "", "production"].includes(attached.environment))) {
    throw new Error(`${hostname} already belongs to another Worker deployment.`);
  }
  const [records, senders, workerDomains] = await Promise.all([
    attached ? [] : api.cf(["dns", "records", "list", "--zone", zone.id, "--name", hostname]),
    api.cf(["email-sending", "subdomains", "list", "--zone", mailZone.id]),
    secrets === null ? [] : api.rest(`/workers/domains?${new URLSearchParams({ service: names.worker })}`),
  ]);
  if (workerDomains.some((entry) => entry.service === names.worker && entry.hostname !== hostname)) {
    throw new Error("The Worker already serves another hostname. Handle that routing change separately.");
  }
  const conflict = records.find((record) => record.name === hostname && ["A", "AAAA", "CNAME"].includes(record.type));
  if (conflict) throw new Error(`${hostname} already has a ${conflict.type} record. Choose a free hostname or migrate that record separately.`);
  const sender = senders.find((entry) => entry.name === emailDomain);
  const database = databases.find((entry) => entry.name === names.database);
  if (database && !database.uuid) throw new Error("Cloudflare returned a D1 database without a UUID.");
  return {
    zone, mailZone, emailDomain,
    databaseId: database?.uuid ?? null,
    bucketExists: Boolean(bucket),
    domainAttached: Boolean(attached),
    mailEnabled: sender?.enabled === true,
    workerExists: secrets !== null,
    secretNames: (secrets ?? []).map(({ name }) => name).sort(),
  };
}
