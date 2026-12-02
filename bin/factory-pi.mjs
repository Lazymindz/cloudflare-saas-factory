import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { AssistantEntry, createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const MAX_FILE_BYTES = 256 * 1024;
const SHA = /^[a-f0-9]{64}$/;

export function sourcePath(path) {
  if (!path || path.length > 240 || /[\\:\u0000-\u001f]/.test(path)) return false;
  return path.split("/").every((part) => {
    if (!part || part === "." || part === "..") return false;
    const name = part.toLowerCase();
    if ([".git", ".wrangler", "node_modules", "wrangler.launch.json"].includes(name)) return false;
    return !(/^(?:\.env|\.dev\.vars)(?:\.|$)/.test(name) && !name.endsWith(".example"));
  });
}

function sha(text) {
  return createHash("sha256").update(text).digest("hex");
}

async function fileStat(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function sourceFile(root, path, createDirectories = false) {
  if (!sourcePath(path)) throw new Error("Use a relative source path within the worktree.");
  const parts = path.split("/");
  let absolute = root;
  for (const [index, part] of parts.entries()) {
    absolute = join(absolute, part);
    const entry = await fileStat(absolute);
    if (index === parts.length - 1) {
      if (entry && !entry.isFile()) throw new Error("Choose a regular text file.");
      return { absolute, entry };
    }
    if (entry && !entry.isDirectory()) throw new Error("Source paths must stay inside regular worktree directories.");
    if (!entry && createDirectories) await mkdir(absolute);
    else if (!entry) throw new Error("This source directory does not exist.");
  }
}

async function readSource(root, path) {
  const { absolute, entry } = await sourceFile(root, path);
  if (!entry) throw new Error("This source file does not exist.");
  if (entry.size > MAX_FILE_BYTES) throw new Error("The source file is larger than 256 KiB.");
  const bytes = await readFile(absolute);
  return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), digest: sha(bytes) };
}

async function writeSource(root, state, path, content, expected) {
  if (Buffer.byteLength(content) > MAX_FILE_BYTES || content.includes("\u0000")) throw new Error("Use UTF-8 text up to 256 KiB.");
  const { absolute, entry } = await sourceFile(root, path, expected === "missing");
  const current = entry ? (await readSource(root, path)).digest : "missing";
  const digest = sha(content);
  if (current === digest) return digest;
  if (current !== expected) throw new Error("This file changed. Read it again and use its current SHA-256.");
  const temporary = await mkdtemp(join(state, "write-"));
  try {
    const file = join(temporary, "source");
    await writeFile(file, content, { flag: "wx", mode: entry ? entry.mode & 0o777 : 0o644 });
    await rename(file, absolute);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return digest;
}

async function listFiles(root, prefix) {
  if (prefix && !sourcePath(prefix)) throw new Error("Use a relative directory within the worktree.");
  let start = root;
  if (prefix) {
    const { absolute } = await sourceFile(root, `${prefix}/.factory-list`);
    start = dirname(absolute);
  }
  const files = [];
  let directories = 0;
  async function scan(directory, base) {
    directories++;
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= 200 || directories >= 100) return;
      const path = base ? `${base}/${entry.name}` : entry.name;
      if (!sourcePath(path)) continue;
      if (entry.isDirectory()) await scan(join(directory, entry.name), path);
      if (entry.isFile()) files.push(path);
    }
  }
  await scan(start, prefix);
  return { files, limited: files.length >= 200 || directories >= 100 };
}

function object(properties, required = Object.keys(properties)) {
  return { type: "object", properties, required, additionalProperties: false };
}

function string(maxLength) {
  return { type: "string", maxLength };
}

function response(value) {
  return { output: [{ type: "text", text: JSON.stringify(value) }] };
}

function codingTools(root, state, check) {
  const path = string(240);
  const digest = string(64);
  const tools = [
    defineTool({
      name: "list_files",
      description: "List source files in the worktree. Use a narrower directory when the result is limited.",
      parameters: object({ directory: path }, []),
      replay: "safe",
      execute: async ({ directory }) => response(await listFiles(root, directory ?? "")),
    }),
    defineTool({
      name: "read_file",
      description: "Read UTF-8 source with its SHA-256. Pass nextOffset as offset to continue a long file.",
      parameters: object({ path, offset: { type: "integer", minimum: 0 } }, ["path"]),
      replay: "safe",
      async execute({ path, offset = 0 }) {
        const { text, digest } = await readSource(root, path);
        const end = offset + 20_000;
        return response({ path, sha256: digest, text: text.slice(offset, end), nextOffset: text.length > end ? end : null });
      },
    }),
    defineTool({
      name: "write_file",
      description: "Create a source file with expectedSha256='missing' or replace a whole file using the SHA-256 from read_file.",
      parameters: object({ path, content: string(MAX_FILE_BYTES), expectedSha256: digest }),
      replay: "safe",
      async execute({ path, content, expectedSha256 }) {
        if (expectedSha256 !== "missing" && !SHA.test(expectedSha256)) throw new Error("Supply a SHA-256 or 'missing'.");
        return response({ path, sha256: await writeSource(root, state, path, content, expectedSha256) });
      },
    }),
    defineTool({
      name: "replace_text",
      description: "Replace one exact text block in a source file using the SHA-256 from read_file.",
      parameters: object({ path, oldText: string(40_000), newText: string(40_000), expectedSha256: digest }),
      replay: "safe",
      async execute({ path, oldText, newText, expectedSha256 }, api, ctx) {
        if (!oldText || !SHA.test(expectedSha256)) throw new Error("Supply a non-empty oldText and the current SHA-256.");
        const current = await readSource(root, path);
        const saved = await api.memo("patch-sha", ctx);
        if (current.digest === saved) return response({ path, sha256: current.digest });
        if (current.digest !== expectedSha256) throw new Error("This file changed. Read it again.");
        const offset = current.text.indexOf(oldText);
        if (offset < 0 || offset !== current.text.lastIndexOf(oldText)) throw new Error("The old text must appear exactly once.");
        const after = current.text.slice(0, offset) + newText + current.text.slice(offset + oldText.length);
        if (!saved) await api.memo("patch-sha", sha(after), ctx);
        return response({ path, sha256: await writeSource(root, state, path, after, expectedSha256) });
      },
    }),
  ];
  if (check) {
    tools.push(defineTool({
      name: "check_app",
      description: "Run the app's fixed checks in its sandbox and return the results.",
      parameters: object({}),
      execute: async (_args, _api, ctx) => response(await check(ctx.abortSignal)),
    }));
  }
  return defineExtension({ name: "factory-coding", tools });
}

export async function runPiAgent({ directory, state, requestId, prompt, models, model, signal, check }) {
  const rootPath = await realpath(directory);
  const ctx = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
  const registry = createRegistry();
  registry.install(codingTools(rootPath, state, check));
  const db = join(state, "agent.sqlite");
  // The runner owns a per-checkout SQLite write lock while this session is open.
  const harness = await Harness.open(await openNodeSqliteStorage(db), {
    models, registry, settings: { toolExecution: "serial", stream: { timeoutMs: 120_000 }, retry: { maxRetries: 2 } },
  }, ctx);
  try {
    const root = await harness.root(ctx, { agent: {
      model, thinkingLevel: "low", maxTurns: 40,
      instructions: "Work only on the submitted app idea. Read AGENTS.md first. Use the source tools and fixed checks. Explain the proposed changes and any limitations. The owner previews, stages and deploys the result.",
    } });
    const submission = await root.submit({ type: "input", content: prompt, requestId }, ctx);
    harness.resume();
    const finished = await submission.wait(ctx);
    if (finished.type !== "input" || finished.status !== "done") {
      throw new Error(`Pi Durable finished with ${finished.status}${finished.reason ? ` (${finished.reason})` : ""}. Check the model and local sign-in.`);
    }
    const answer = await root.commit((tx) => tx.entry(AssistantEntry, finished.answer), ctx);
    return answer?.model?.[0]?.content.filter((block) => block.type === "text").map((block) => block.text).join("\n") ?? "";
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}
