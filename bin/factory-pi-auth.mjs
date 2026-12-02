import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { factoryStateDir, privateDatabase, privateDirectory } from "./factory-state.mjs";

const PROVIDER = "openai";

function authDatabase() {
  const root = factoryStateDir();
  privateDirectory(root);
  const db = privateDatabase(join(root, "auth", "local.sqlite"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS auth (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function row(db, key) {
  return db.prepare("SELECT value FROM auth WHERE key = ?").get(key)?.value;
}

function put(db, key, value) {
  db.prepare("INSERT INTO auth (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

function withAuthDb(read) {
  const db = authDatabase();
  try {
    return read(db);
  } finally {
    db.close();
  }
}

const credentialStore = {
  async read(provider) {
    return withAuthDb((db) => JSON.parse(row(db, `credential:${provider}`) ?? "null") ?? undefined);
  },
  async list() {
    const credential = await this.read(PROVIDER);
    return credential ? [{ providerId: PROVIDER, type: credential.type }] : [];
  },
  async modify(provider, change, { signal } = {}) {
    const db = authDatabase();
    try {
      // Hold the write lock across OAuth refresh so two runners never rotate the same token.
      db.exec("BEGIN IMMEDIATE");
      const key = `credential:${provider}`;
      const current = JSON.parse(row(db, key) ?? "null") ?? undefined;
      const next = await change(current);
      signal?.throwIfAborted();
      if (next) put(db, key, JSON.stringify(next));
      db.exec("COMMIT");
      return next ?? current;
    } finally {
      db.close();
    }
  },
  async delete(provider) {
    withAuthDb((db) => db.prepare("DELETE FROM auth WHERE key = ?").run(`credential:${provider}`));
  },
};

export async function piModel() {
  const method = process.env.FACTORY_PI_AUTH || "chatgpt";
  if (!["chatgpt", "api-key"].includes(method)) throw new Error("Set FACTORY_PI_AUTH to chatgpt or api-key.");
  if (method === "chatgpt" && (await credentialStore.read(PROVIDER))?.type !== "oauth") {
    throw new Error("Run bun run launch factory login to sign this local Pi runner in with ChatGPT.");
  }
  if (method === "api-key" && !process.env.OPENAI_API_KEY?.trim()) {
    throw new Error("Set OPENAI_API_KEY on the runner for FACTORY_PI_AUTH=api-key.");
  }
  const models = createModels({
    ...(method === "chatgpt" ? { credentials: credentialStore } : {}),
    authContext: {
      env: async (name) => method === "api-key" && name === "OPENAI_API_KEY" ? process.env.OPENAI_API_KEY : undefined,
      fileExists: async () => false,
    },
  });
  models.setProvider(openaiProvider());
  const modelId = process.env.FACTORY_PI_MODEL || "gpt-6-sol";
  if (!models.getModels(PROVIDER).some((model) => model.id === modelId)) {
    throw new Error(`Set FACTORY_PI_MODEL to a supported OpenAI model. Unknown model: ${modelId}`);
  }
  return { models, model: { provider: PROVIDER, modelId }, method };
}

export async function loginPi() {
  if (!process.stdin.isTTY) throw new Error("Run factory login in a terminal to complete ChatGPT consent.");
  const deviceId = withAuthDb((db) => {
    db.prepare("INSERT OR IGNORE INTO auth (key, value) VALUES ('installation', ?)").run(randomUUID());
    return row(db, "installation");
  });
  const provider = openaiProvider();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const abort = new AbortController();
  rl.once("SIGINT", () => abort.abort());
  try {
    const credential = await provider.auth.oauth.login({
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10 * 60_000)]),
      async prompt(input) {
        const signal = input.signal ?? abort.signal;
        if (input.type !== "select") {
          return rl.question(`${input.message} `, { signal });
        }
        input.options.forEach((option, index) => console.log(`${index + 1}. ${option.label}`));
        const selected = input.options[Number(await rl.question(`${input.message} `, { signal })) - 1];
        if (!selected) throw new Error("Choose one of the listed options.");
        return selected.id;
      },
      notify(event) {
        if (event.type === "auth_url") {
          console.log(`Open this URL in your browser:\n${event.url}`);
          if (event.instructions) console.log(event.instructions);
        } else if (event.type === "device_code") {
          console.log(`Open ${event.verificationUri} and enter ${event.userCode}.`);
        } else {
          console.log(event.message);
        }
      },
    }, { getDeviceId: () => deviceId, agentName: "Cloudflare SaaS Software Factory" });
    await credentialStore.modify(PROVIDER, async () => credential);
    console.log("This Pi runner is signed in with ChatGPT.");
  } finally {
    rl.close();
  }
}

export async function logoutPi() {
  await credentialStore.delete(PROVIDER);
  console.log("Removed the local factory's saved ChatGPT sign-in.");
}
