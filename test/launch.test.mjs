import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buyDomain, cloudflare, domainQuote } from "../bin/cloudflare.mjs";
import { applyLaunch, launchPlan, readProject } from "../bin/launch.mjs";

const accountId = "a".repeat(32);
const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: "mock-token" };
const cli = fileURLToPath(new URL("../bin/cf-saas.mjs", import.meta.url));
let temporary;

afterEach(() => {
  if (temporary) rmSync(temporary, { force: true, recursive: true });
  temporary = undefined;
});

function newApp(extra = []) {
  temporary = mkdtempSync(join(tmpdir(), "saas-launch-test-"));
  const directory = join(temporary, "notes");
  const args = [cli, "init", directory, "--name", "notes", "--domain", "notes.example.com", ...extra];
  const created = spawnSync(process.execPath, args, { encoding: "utf8" });
  expect(created.status).toBe(0);
  expect(created.stderr).toBe("");
  return { directory, args };
}

test("init creates a portable project with its skill and private local environment", () => {
  const { directory, args } = newApp();
  expect(existsSync(join(directory, ".agents", "skills", "cloudflare-saas-launch", "SKILL.md"))).toBe(true);
  expect(existsSync(join(directory, "migrations", "0001_auth.sql"))).toBe(true);
  expect(existsSync(join(directory, "node_modules"))).toBe(false);
  expect(statSync(join(directory, ".dev.vars")).mode & 0o777).toBe(0o600);
  const secret = readFileSync(join(directory, ".dev.vars"), "utf8");
  expect(spawnSync(process.execPath, args, { encoding: "utf8" }).status).toBe(1);
  expect(readFileSync(join(directory, ".dev.vars"), "utf8")).toBe(secret);
});

test("Registrar buys only after the quote matches, and polls an existing registration", async () => {
  const directory = process.cwd();
  let price = "10.00";
  let registered = false;
  let statusError = 404;
  const purchases = [];
  const domain = "notes-example.com";
  const api = cloudflare(directory, {
    ...env, CLOUDFLARE_API_HEADERS: '{"Authorization":"override"}', STRIPE_SECRET_KEY: "mock-stripe",
  }, async (command, args, options) => {
    expect(command).toBe(process.execPath);
    expect(args[0]).toBe(join(directory, "node_modules", "cf", "bin", "cf"));
    expect(args.at(-1)).toBe("--quiet");
    expect(options.env.CLOUDFLARE_ACCOUNT_ID).toBe(accountId);
    expect(options.env.CLOUDFLARE_API_TOKEN).toBe("mock-token");
    expect(options.env.CLOUDFLARE_API_HEADERS).toBeUndefined();
    expect(options.env.STRIPE_SECRET_KEY).toBeUndefined();
    if (args[3] === "get-registration-status") {
      expect(args.slice(1, -1)).toEqual(["registrar", "registrations", "get-registration-status", domain]);
      if (registered) return { stdout: JSON.stringify({ state: "in_progress", completed: false }) };
      throw Object.assign(new Error("cf failed"), {
        stderr: `┌ APIError\n│ ${statusError} denied · HTTP /accounts/${accountId}/registrar/registrations/${domain}/registration-status\n└`,
      });
    }
    expect(args.slice(1, -1)).toEqual(["registrar", "registrations", "check", domain]);
    return {
      stdout: JSON.stringify({ domains: [{
        name: domain, registrable: true, tier: "standard",
        pricing: { registration_cost: price, renewal_cost: "12.00", currency: "USD" },
      }] }),
    };
  }, async (url, init) => {
    expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${accountId}/registrar/registrations`);
    expect(init.method).toBe("POST");
    expect(init.headers.Prefer).toBe("respond-async");
    purchases.push(JSON.parse(init.body));
    registered = true;
    return Response.json({ success: true, result: { state: "in_progress", completed: false } }, { status: 202 });
  });
  const quoted = await domainQuote(api, domain);
  statusError = 403;
  await expect(buyDomain(api, domain, quoted.confirmation)).rejects.toThrow("403");
  statusError = 404;
  price = "11.00";
  await expect(buyDomain(api, domain, quoted.confirmation)).rejects.toThrow("does not match");
  expect(purchases).toHaveLength(0);
  const current = await domainQuote(api, domain);
  expect((await buyDomain(api, domain, current.confirmation)).state).toBe("in_progress");
  expect((await buyDomain(api, domain, current.confirmation)).state).toBe("in_progress");
  expect(purchases).toEqual([{ domain_name: domain, years: 1, auto_renew: false }]);
});

test("apply rejects a changed app, then provisions and reuses resources in the confirmed account", async () => {
  const { directory } = newApp(["--factory-owner", "Owner@example.com"]);
  const factoryToken = "4".repeat(64);
  const factoryEnv = { ...env, FACTORY_RUNNER_TOKEN: factoryToken };
  let project = await readProject(directory);
  const names = project.names;
  const steps = [];
  const published = { database: false, bucket: false, sender: false, worker: false };
  const api = {
    accountId,
    async zoneFor() { return { id: "zone123", name: "example.com" }; },
    async rest(path) {
      expect(path).toStartWith("/workers/domains?");
      return published.worker ? [{ service: names.worker, hostname: project.hostname }] : [];
    },
    async cf(args, options = {}) {
      const command = args.slice(0, args[0] === "d1" ? 2 : 3).join(" ");
      switch (command) {
        case "d1 create":
          expect(args).toEqual(["d1", "create", "--name", names.database]);
          published.database = true;
          steps.push("database");
          return { uuid: "db-id" };
        case "r2 buckets create":
          expect(args).toEqual(["r2", "buckets", "create", "--name", names.bucket]);
          published.bucket = true;
          steps.push("bucket");
          return {};
        case "email-sending subdomains create":
          expect(args).toEqual(["email-sending", "subdomains", "create", "--zone", "zone123", "--name", project.hostname]);
          published.sender = true;
          steps.push("mail");
          return { enabled: true };
        case "d1 list":
          return published.database ? [{ name: names.database, uuid: "db-id" }] : [];
        case "r2 buckets get":
          expect(options.missing).toBe(true);
          return published.bucket ? { name: names.bucket } : null;
        case "workers secrets list":
          expect(options.missing).toBe(true);
          return published.worker ? [{ name: "BETTER_AUTH_SECRET" }, { name: "FACTORY_RUNNER_TOKEN" }] : null;
        case "dns records list":
          return [];
        case "email-sending subdomains list":
          return published.sender ? [{ name: project.hostname, enabled: true }] : [];
      }
      throw new Error(`Unexpected mock cf command ${args.join(" ")}`);
    },
  };
  function run(cwd, childEnv, command, args) {
    expect(cwd).toBe(directory);
    if (command === "bun") {
      expect(childEnv.CLOUDFLARE_API_TOKEN).toBeUndefined();
      expect(childEnv.FACTORY_RUNNER_TOKEN).toBeUndefined();
      return;
    }
    expect(childEnv.CLOUDFLARE_ACCOUNT_ID).toBe(accountId);
    const config = JSON.parse(readFileSync(join(directory, "wrangler.launch.json"), "utf8"));
    expect(config.account_id).toBe(accountId);
    expect(config.d1_databases[0].database_id).toBe("db-id");
    expect(config.routes).toEqual([{ pattern: project.hostname, custom_domain: true }]);
    expect(config.vars.FACTORY_OWNER_EMAIL).toBe("owner@example.com");
    expect(config.vars.FACTORY_INSTANCE).toBe(project.instance);
    expect(config.vars.FACTORY_RUNNER_TOKEN).toBeUndefined();
    if (args[1] === "d1") {
      steps.push("migrate");
    } else {
      const secretIndex = args.indexOf("--secrets-file");
      if (!published.worker) {
        expect(statSync(args[secretIndex + 1]).mode & 0o777).toBe(0o600);
        const secrets = JSON.parse(readFileSync(args[secretIndex + 1], "utf8"));
        expect(secrets.BETTER_AUTH_SECRET).toHaveLength(64);
        expect(secrets.FACTORY_RUNNER_TOKEN).toBe(factoryToken);
      } else expect(secretIndex).toBe(-1);
      published.worker = true;
      steps.push("deploy");
    }
  }
  const initial = await launchPlan(directory, project, api, env);
  writeFileSync(join(directory, "public", "copy.txt"), "New app content");
  await expect(applyLaunch(directory, project, api, initial.confirmation, env, run)).rejects.toThrow("Plan changed");
  expect(steps).toEqual([]);

  const unconfigured = await launchPlan(directory, project, api, env);
  await expect(applyLaunch(directory, project, api, unconfigured.confirmation, env, run))
    .rejects.toThrow("Supply FACTORY_RUNNER_TOKEN");
  const plan = await launchPlan(directory, project, api, factoryEnv);
  expect(JSON.stringify(plan)).not.toContain(factoryToken);
  await applyLaunch(directory, project, api, plan.confirmation, factoryEnv, run);
  expect(steps).toEqual(["database", "bucket", "mail", "migrate", "deploy"]);
  project = await readProject(directory);
  expect(project.accountId).toBe(accountId);
  const repeat = await launchPlan(directory, project, api, env);
  await applyLaunch(directory, project, api, repeat.confirmation, env, run);
  expect(steps).toEqual(["database", "bucket", "mail", "migrate", "deploy", "migrate", "deploy"]);
});
