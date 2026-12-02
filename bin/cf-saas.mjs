#!/usr/bin/env node

import { randomBytes } from "node:crypto";
import { access, cp, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buyDomain, cloudflare, domainName, domainQuote, domainStatus } from "./cloudflare.mjs";
import { applyLaunch, factoryOwnerAddress, launchPlan, localCheck, readProject, verifyLaunch } from "./launch.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const template = [
  ".agents", ".dev.vars.example", "AGENTS.md", "README.md", "bin", "bun.lock", "docs",
  "migrations", "package.json", "public", "src", "test", "tsconfig.json", "wrangler.jsonc",
];
const help = `Cloudflare SaaS Factory

  cf-saas init <directory> --name <name> --domain <hostname> [--email-from <sender>] [--factory-owner <email>]
  cf-saas check
  cf-saas domain quote <domain>
  cf-saas domain status <domain>
  cf-saas domain buy <domain> --confirm <quote-hash>
  cf-saas plan
  cf-saas apply --confirm <plan-hash>
  cf-saas verify
  cf-saas factory <login|auth-status|logout|doctor|work|preview|stage>

Run domain, plan, and apply from the starter or generated app with its locked
dependencies installed. Cloudflare commands read CLOUDFLARE_ACCOUNT_ID and
CLOUDFLARE_API_TOKEN from the current environment. Wrangler handles local
development, migrations, and deployment.
`;

function output(value) {
  console.log(JSON.stringify(value, null, 2));
}

function requireCount(positionals, count) {
  if (positionals.length !== count) throw new Error("Invalid arguments. Run cf-saas --help.");
}

async function init(directory, { name, domain, "email-from": sender, "factory-owner": factoryOwner }) {
  const hostname = domainName(domain);
  if (!/^[a-z](?:[a-z0-9-]{0,28}[a-z0-9])?$/.test(name ?? "")) {
    throw new Error("Use a project name of 1–30 lowercase letters, digits, or hyphens.");
  }
  const emailFrom = sender ?? `sign-in@${hostname}`;
  const [local, mailDomain, ...extra] = emailFrom.split("@");
  if (!/^[a-zA-Z0-9._+-]+$/.test(local) || !mailDomain || extra.length) {
    throw new Error("Use a sender address such as sign-in@mg.example.com.");
  }
  domainName(mailDomain);
  const factoryOwnerEmail = factoryOwnerAddress(factoryOwner);
  const instance = randomBytes(4).toString("hex");
  // mkdir without recursive prevents overwriting an existing app.
  await mkdir(directory);
  for (const path of template) await cp(join(root, path), join(directory, path), { recursive: true });
  await writeFile(join(directory, ".gitignore"), [
    "node_modules/", ".wrangler/", "wrangler.launch.json", ".dev.vars*", "!.dev.vars.example", ".env*", "!.env.example",
    "auth.json", "*.pem", "*.key", "*.p12", "*.pfx", "*.sqlite", "*.sqlite-*", "*.db", "*.db-*", "",
  ].join("\n"));
  await writeFile(join(directory, ".dev.vars"), [
    "APP_URL=http://localhost:8787",
    `BETTER_AUTH_SECRET=${randomBytes(32).toString("hex")}`,
    "LOCAL_EMAIL_LOG=true",
    ...(factoryOwnerEmail ? [
      `FACTORY_OWNER_EMAIL=${factoryOwnerEmail}`, `FACTORY_INSTANCE=${instance}`,
      `FACTORY_RUNNER_TOKEN=${randomBytes(32).toString("hex")}`,
    ] : []),
    "",
  ].join("\n"), { mode: 0o600 });
  await writeFile(join(directory, "launch.json"), JSON.stringify({
    name,
    instance,
    accountId: null,
    hostname,
    emailFrom,
    stripePrice: null,
    factoryOwnerEmail,
  }, null, 2) + "\n");
  return { directory, hostname, next: ["bun install --frozen-lockfile", "bun run db:local", "bun run dev"] };
}

async function main() {
  if (process.argv.length === 2 || process.argv.slice(2).includes("--help")) {
    console.log(help);
    return;
  }
  const [command, ...args] = process.argv.slice(2);
  if (command === "init") {
    const { positionals, values } = parseArgs({
      args, allowPositionals: true, options: {
        name: { type: "string" }, domain: { type: "string" }, "email-from": { type: "string" },
        "factory-owner": { type: "string" },
      },
    });
    requireCount(positionals, 1);
    output(await init(resolve(positionals[0]), values));
    return;
  }
  if (command === "factory") {
    const { factoryCommand } = await import("./factory.mjs");
    await factoryCommand(args);
    return;
  }
  if (command === "domain") {
    const [action, ...domainArgs] = args;
    const { positionals, values } = parseArgs({
      args: domainArgs, allowPositionals: true, options: action === "buy" ? { confirm: { type: "string" } } : {},
    });
    requireCount(positionals, 1);
    const domain = domainName(positionals[0]);
    const api = cloudflare(process.cwd());
    if (action === "quote") output(await domainQuote(api, domain));
    else if (action === "status") output(await domainStatus(api, domain));
    else if (action === "buy") output(await buyDomain(api, domain, values.confirm));
    else throw new Error("Use domain quote, domain status, or domain buy.");
    return;
  }

  const directory = process.cwd();
  if (command === "check") {
    requireCount(args, 0);
    await access(join(directory, "node_modules", "wrangler", "bin", "wrangler.js"))
      .catch(() => { throw new Error("Install the starter dependencies with bun install --frozen-lockfile."); });
    localCheck(directory);
    return;
  }
  if (!["plan", "apply", "verify"].includes(command)) throw new Error("Unknown command. Run cf-saas --help.");
  const { positionals, values } = parseArgs({
    args, allowPositionals: true, options: command === "apply" ? { confirm: { type: "string" } } : {},
  });
  requireCount(positionals, 0);
  const project = await readProject(directory);
  if (command === "verify") output(await verifyLaunch(project));
  if (command === "plan") output(await launchPlan(directory, project, cloudflare(directory)));
  if (command === "apply") output(await applyLaunch(directory, project, cloudflare(directory), values.confirm));
}

try {
  await main();
} catch (error) {
  console.error(`cf-saas: ${error.message}`);
  process.exitCode = 1;
}
