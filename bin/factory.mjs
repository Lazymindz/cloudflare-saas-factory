import { spawn } from "node:child_process";
import { access, cp, lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { readProject } from "./launch.mjs";

const MAX_PATCH_BYTES = 96 * 1024;
const MINUTE = 60_000;
const INSTALL = ["bun", "install", "--frozen-lockfile", "--ignore-scripts"];
const CHECKS = [
  ["Install locked dependencies", INSTALL],
  ["Type check", ["bun", "run", "typecheck"]],
  ["Tests", ["bun", "test"]],
];
const HEAD_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const ID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SAFE_ENV = ["PATH", "HOME", "USERPROFILE", "USER", "LOGNAME", "TMPDIR", "TMP", "TEMP", "LANG",
  "LC_ALL", "SHELL", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "CODEX_HOME", "BUN_INSTALL_CACHE_DIR"];

function commandEnv() {
  return Object.fromEntries(SAFE_ENV.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
}

function run(directory, command, args, { timeout = 30_000, env = commandEnv(), input, maxBytes = 32_000, signal } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== "win32";
    const child = spawn(command, args, { cwd: directory, env, detached: grouped, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let truncated = false;
    let timedOut = false;
    function kill() {
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") child.kill("SIGKILL");
      }
    }
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeout);
    signal?.addEventListener("abort", kill, { once: true });
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
    }
    function capture(buffer, data) {
      if (buffer.length + data.length > maxBytes) truncated = true;
      return Buffer.concat([buffer, data]).subarray(-maxBytes);
    }
    child.stdout.on("data", (data) => { stdout = capture(stdout, data); });
    child.stderr.on("data", (data) => { stderr = capture(stderr, data); });
    child.stdin.on("error", () => {}); // A command can exit without reading its input.
    child.stdin.end(input);
    child.once("error", (error) => {
      cleanup();
      reject(new Error(error.code === "ENOENT" ? `Install ${command} on the runner.` : error.message));
    });
    child.once("close", (status) => {
      cleanup();
      if (signal?.aborted) reject(signal.reason);
      else resolve({ status, stdout, stderr, truncated, timedOut });
    });
  });
}

function cleanText(value, limit) {
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\b(?:sk-|sk_live_|sk_test_|rk_live_|rk_test_|whsec_|ghp_|github_pat_)[a-zA-Z0-9_-]{16,}\b/g, "[redacted]")
    .trim().slice(-limit);
}

function commandOutput(result, limit) {
  return cleanText([result.stdout.toString(), result.stderr.toString()].filter(Boolean).join("\n"), limit);
}

async function git(directory, args, options) {
  const result = await run(directory, "git", ["-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"), ...args], options);
  if (result.status !== 0) throw new Error(`Git ${args[0]} failed. ${commandOutput(result, 900)}`);
  return result;
}

async function gitHead(directory) {
  const { stdout: top } = await git(directory, ["rev-parse", "--show-toplevel"]);
  if (await realpath(top.toString().trim()) !== await realpath(directory)) {
    throw new Error("Run factory commands from the app repository root.");
  }
  const { stdout } = await git(directory, ["rev-parse", "HEAD"]);
  const head = stdout.toString().trim();
  if (!HEAD_PATTERN.test(head)) throw new Error("Commit the app to Git before running the factory.");
  return head;
}

function runnerClient() {
  let origin;
  try {
    const url = new URL(process.env.FACTORY_URL ?? "");
    const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.origin + "/" !== url.href || (url.protocol !== "https:" && (!isLocal || url.protocol !== "http:"))) {
      throw new Error("Invalid factory origin.");
    }
    origin = url.origin;
  } catch {
    throw new Error("Set FACTORY_URL to the app's HTTPS origin or its local loopback origin.");
  }
  const token = process.env.FACTORY_RUNNER_TOKEN;
  if (!/^[a-f0-9]{64}$/.test(token ?? "")) throw new Error("Set FACTORY_RUNNER_TOKEN to the app's runner secret.");
  const request = async (path = "", body) => {
    const response = await fetch(`${origin}/api/factory/runner${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 204) return null;
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(data.error ?? `Factory API returned HTTP ${response.status}.`);
      error.status = response.status;
      throw error;
    }
    return data;
  };
  return { origin, request };
}

const offlineSandbox = ["-c", "sandbox_workspace_write.network_access=false"];

async function sandbox(directory, args, signal, denied = []) {
  const rules = denied.map((path) => `${JSON.stringify(path)} = "deny"`).join(", ");
  const policy = denied.length
    ? ["-P", "factory-checks", "-c", 'permissions.factory-checks.extends=":workspace"',
      "-c", `permissions.factory-checks.filesystem={${rules}}`, "-c", "permissions.factory-checks.network.enabled=false"]
    : ["-c", 'sandbox_mode="workspace-write"', ...offlineSandbox];
  return run(directory, "codex", ["sandbox", ...policy, "--", ...args],
    { timeout: 3 * MINUTE, signal });
}

async function checkApp(directory, signal, denied) {
  const checks = [];
  for (const [name, args] of CHECKS) {
    const check = await sandbox(directory, args, signal, denied);
    checks.push(`${name}: ${check.status === 0 ? "passed" : check.timedOut ? "timed out" : "failed"}\n${commandOutput(check, 1900)}`.trim());
    if (check.status !== 0) return { passed: false, output: checks.join("\n\n") };
  }
  return { passed: true, output: checks.join("\n\n") };
}

async function snapshotChecks(directory, signal, denied) {
  const { sourcePath } = await import("./factory-pi.mjs");
  const snapshot = await mkdtemp(join(tmpdir(), "saas-factory-check-"));
  try {
    await cp(directory, snapshot, { recursive: true, filter: async (path) => {
      const fromRoot = relative(directory, path).split(process.platform === "win32" ? "\\" : "/").join("/");
      return !fromRoot || (sourcePath(fromRoot) && !(await lstat(path)).isSymbolicLink());
    } });
    return await checkApp(snapshot, signal, denied);
  } finally {
    await rm(snapshot, { recursive: true, force: true });
  }
}

async function fileExists(path) {
  return access(path).then(() => true, (error) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}

function codingBrief(task, feedback) {
  return [
    "Implement this owner-requested change in the current Git worktree. Follow the repository instructions.",
    "The worktree is disposable. Edit the source here, and leave changes for review. No commits, pushes, deployments, or secret access.",
    "Keep the patch small. Summarize the changes and any limitations in your final message. Fixed checks run after you finish.",
    `Title: ${task.title}`,
    `Brief:\n${task.brief}`,
    `Acceptance criteria:\n${task.acceptance}`,
    ...(feedback ? [`Owner feedback for this attempt:\n${feedback}`] : []),
  ].join("\n\n");
}

async function codexCandidate(worktree, prompt) {
  const env = commandEnv();
  if (process.env.OPENAI_API_KEY) env.OPENAI_API_KEY = process.env.OPENAI_API_KEY;
  const model = process.env.FACTORY_CODEX_MODEL;
  const agent = await run(worktree, "codex", [
    "--ask-for-approval", "never", "exec", "--sandbox", "workspace-write", ...offlineSandbox,
    "--ignore-user-config", "--ephemeral", ...(model ? ["--model", model] : []), "-",
  ], { timeout: 15 * MINUTE, env, input: prompt });
  if (agent.status !== 0) throw new Error(agent.timedOut ? "Codex timed out." : `Codex failed. ${commandOutput(agent, 1300)}`);
  return agent.stdout.toString();
}

async function removeWorktree(directory, worktree) {
  await git(directory, ["worktree", "remove", "--force", worktree]).catch(() => {
    console.error(`Clean up the temporary Git worktree at ${worktree}.`);
  });
}

async function collectPatch(directory, baseCommit) {
  const { stdout: head } = await git(directory, ["rev-parse", "HEAD"]);
  if (head.toString().trim() !== baseCommit) throw new Error("The agent changed the worktree HEAD.");
  await git(directory, ["add", "-A"]);
  const { stdout: names, truncated } = await git(directory, ["diff", "--cached", "--name-only", "--no-renames", "-z"]);
  if (truncated || names.toString().split("\u0000").some((name) => name.split("/").some((part) =>
    ([".env", ".dev.vars"].some((prefix) => part === prefix || part.startsWith(`${prefix}.`)) && !part.endsWith(".example")) ||
    ["wrangler.launch.json", ".wrangler", "node_modules"].includes(part)))) {
    throw new Error("Patch contains generated files or local configuration. Keep only source changes.");
  }
  const diff = await git(directory, ["diff", "--cached", "--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv"],
    { maxBytes: MAX_PATCH_BYTES + 1 });
  if (diff.truncated || diff.stdout.length > MAX_PATCH_BYTES) throw new Error("Patch exceeds 96 KiB. Split the task into smaller changes.");
  return new TextDecoder("utf-8", { fatal: true }).decode(diff.stdout);
}

async function buildCandidate(directory, baseCommit, { run: attempt, task }, durable) {
  const temporary = durable?.directory ?? await mkdtemp(join(tmpdir(), "saas-factory-"));
  const worktree = join(temporary, "repo");
  const result = { status: "failed", baseCommit, summary: "", checks: "", patch: "" };
  let attached = false;
  try {
    const exists = durable && await fileExists(join(worktree, ".git"));
    if (exists) {
      if (await gitHead(worktree) !== baseCommit) throw new Error("The recovery worktree no longer matches its recorded base commit.");
    } else {
      if (durable && await fileExists(join(temporary, "agent.sqlite"))) throw new Error("The worktree for this Pi session is missing.");
      await git(directory, ["worktree", "add", "--detach", worktree, baseCommit]);
    }
    attached = true;
    const signal = durable?.signal;
    if (!durable) {
      const dependencies = await sandbox(worktree, INSTALL, signal);
      if (dependencies.status !== 0) {
        result.checks = `Dependency setup failed\n${commandOutput(dependencies, 1900)}`;
        throw new Error("Populate the Bun cache from the committed app checkout, then retry.");
      }
    }
    const prompt = codingBrief(task, attempt.feedback);
    const answer = durable
      ? await durable.agent(worktree, attempt.id, prompt, (toolSignal) =>
        snapshotChecks(worktree, toolSignal ? AbortSignal.any([signal, toolSignal]) : signal, durable.denied))
      : await codexCandidate(worktree, prompt);
    result.summary = cleanText(answer, 4000) || "The agent returned a patch for review.";
    const checks = durable ? await snapshotChecks(worktree, signal, durable.denied) : await checkApp(worktree, signal);
    result.checks = checks.output;
    if (!checks.passed) throw new Error("App checks failed. See run checks.");
    signal?.throwIfAborted();
    result.patch = await collectPatch(worktree, baseCommit);
    if (!result.patch) throw new Error("The agent completed without a source change.");
    result.status = "review";
  } catch (error) {
    durable?.signal.throwIfAborted();
    result.summary = cleanText([error.message, result.summary].filter(Boolean).join("\n\n"), 4000);
    if (attached && !result.patch) result.patch = await collectPatch(worktree, baseCommit).catch(() => "");
  } finally {
    if (!durable) {
      if (attached) await removeWorktree(directory, worktree);
      await rm(temporary, { recursive: true, force: true }).catch(() => {});
    }
  }
  return result;
}

async function reportResult(client, id, result) {
  for (let attempt = 1; ; attempt++) {
    try {
      await client(`/runs/${id}/result`, result);
      return;
    } catch (error) {
      if (attempt === 3 || (error.status && error.status < 500)) throw error;
      await wait(attempt * 1000);
    }
  }
}

function keepLease(client, run, runnerId, stop) {
  const guard = new AbortController();
  let until = run.leaseUntil;
  let timer;
  const tick = async () => {
    if (stop.aborted || guard.signal.aborted) return;
    try {
      const renewed = await client(`/runs/${run.id}/lease`, { runnerId });
      until = renewed.leaseUntil;
    } catch (error) {
      if (error.status === 409 || Date.now() >= until) {
        guard.abort(new Error("Factory lease ended. The local Pi session was preserved."));
        return;
      }
    }
    if (!stop.aborted && !guard.signal.aborted) timer = setTimeout(tick, 20_000).unref();
  };
  timer = setTimeout(tick, 20_000).unref();
  return {
    signal: AbortSignal.any([guard.signal, stop]),
    close() {
      clearTimeout(timer);
      guard.abort();
    },
  };
}

async function runWithPi(directory, base, job, client, durable) {
  const { host, model, state, denied, stop } = durable;
  const id = job.run.id;
  if (!ID_PATTERN.test(id ?? "")) throw new Error("Invalid run ID from the factory.");
  const lease = keepLease(client, job.run, host.runnerId, stop);
  const path = join(host.path, id);
  try {
    state.privateDirectory(path);
    const receipt = join(path, "attempt.json");
    const recorded = await state.readState(receipt) ?? { baseCommit: base };
    if (!HEAD_PATTERN.test(recorded.baseCommit)) throw new Error("Invalid base commit in local attempt state.");
    const resultPath = join(path, "result.json");
    let result = await state.readState(resultPath);
    if (!result) {
      await state.writeState(receipt, recorded);
      const { runPiAgent } = await import("./factory-pi.mjs");
      result = await buildCandidate(directory, recorded.baseCommit, job, {
        directory: path, signal: lease.signal, denied,
        agent: (worktree, requestId, prompt, check) => runPiAgent({
          directory: worktree, state: path, requestId, prompt, check, ...model,
          signal: AbortSignal.any([lease.signal, AbortSignal.timeout(18 * MINUTE)]),
        }),
      });
      await state.writeState(resultPath, result);
    }
    lease.signal.throwIfAborted();
    const pending = join(host.path, "pending.json");
    await state.writeState(pending, { id });
    await reportResult(client, id, { ...result, runnerId: host.runnerId });
    const worktree = join(path, "repo");
    if (await fileExists(join(worktree, ".git"))) await removeWorktree(directory, worktree);
    await rm(pending, { force: true });
    return result;
  } finally {
    lease.close();
  }
}

async function flushPending(directory, client, { state, host }) {
  const path = join(host.path, "pending.json");
  const pending = await state.readState(path);
  if (!pending) return null;
  if (!ID_PATTERN.test(pending.id ?? "")) throw new Error("Invalid local factory delivery receipt.");
  const attempt = join(host.path, pending.id);
  const result = await state.readState(join(attempt, "result.json"));
  if (!result) throw new Error("Missing factory result for a pending delivery.");
  try {
    await reportResult(client, pending.id, { ...result, runnerId: host.runnerId });
  } catch (error) {
    if (error.status !== 409) throw error;
    const job = await client("/claim", { runnerId: host.runnerId, resumeId: pending.id });
    if (!job) {
      // The saved result remains on disk. A later claim of this run can send it.
      await rm(path, { force: true });
      return null;
    }
    await reportResult(client, pending.id, { ...result, runnerId: host.runnerId });
  }
  const worktree = join(attempt, "repo");
  if (await fileExists(join(worktree, ".git"))) await removeWorktree(directory, worktree);
  await rm(path, { force: true });
  return { id: pending.id, status: result.status };
}

async function work(directory, client, watch, durable) {
  if (durable) {
    const delivered = await flushPending(directory, client, durable);
    if (delivered) {
      console.log(JSON.stringify(delivered));
      if (!watch) return;
    }
  }
  do {
    durable?.stop.throwIfAborted();
    const base = await gitHead(directory);
    let job;
    try {
      job = await client("/claim", durable ? { runnerId: durable.host.runnerId } : {});
    } catch (error) {
      if (!watch || (error.status && error.status < 500)) throw error;
      console.error(`Could not claim work. ${error.message}`);
    }
    if (job) {
      console.error(`Working on ${cleanText(job.task.title, 120)} (attempt ${job.run.attempt}).`);
      const result = durable ? await runWithPi(directory, base, job, client, durable) : await buildCandidate(directory, base, job);
      if (!durable) await reportResult(client, job.run.id, result);
      console.log(JSON.stringify({ id: job.run.id, status: result.status }));
    } else {
      if (!watch) console.log(JSON.stringify({ status: "idle" }));
      if (watch) await wait(10_000, undefined, { signal: durable?.stop });
    }
  } while (watch);
}

async function candidate(client, id) {
  if (!ID_PATTERN.test(id ?? "")) throw new Error("Provide a factory run ID.");
  const { run: result } = await client(`/runs/${id}`);
  if (result.id !== id || !HEAD_PATTERN.test(result.baseCommit) || !result.patch.startsWith("diff --git ")) {
    throw new Error("This run has no candidate patch.");
  }
  return result;
}

async function applyPatch(directory, patch) {
  await git(directory, ["apply", "--check", "--index", "-"], { input: patch });
  await git(directory, ["apply", "--index", "-"], { input: patch });
}

async function stage(directory, client, id) {
  const result = await candidate(client, id);
  if (result.status !== "approved") throw new Error("Approve this run in the Software Factory before staging it.");
  if (await gitHead(directory) !== result.baseCommit) {
    throw new Error("The checkout has moved since this run. Queue a fresh task against the current commit.");
  }
  const { stdout } = await git(directory, ["status", "--porcelain", "--untracked-files=all"]);
  if (stdout.length) throw new Error("Use a clean checkout before staging an approved patch.");
  await applyPatch(directory, result.patch);
  console.log(JSON.stringify({ status: "staged", id, baseCommit: result.baseCommit }));
}

async function preview(directory, client, id, path) {
  const result = await candidate(client, id);
  const target = resolve(directory, path);
  const fromRepo = relative(await realpath(directory), join(await realpath(dirname(target)), basename(target)));
  if (!fromRepo || (!isAbsolute(fromRepo) && fromRepo.split(/[\\/]/)[0] !== "..")) {
    throw new Error("Choose a new preview directory outside the app repository.");
  }
  const exists = await access(target).then(() => true, (error) => {
    if (error.code !== "ENOENT") throw error;
    return false;
  });
  if (exists) throw new Error("Choose a preview directory that does not exist.");
  await gitHead(directory);
  await git(directory, ["worktree", "add", "--detach", target, result.baseCommit]);
  try {
    await applyPatch(target, result.patch);
  } catch (error) {
    await git(directory, ["worktree", "remove", "--force", target]);
    throw error;
  }
  console.log(JSON.stringify({ status: "preview-ready", directory: target, baseCommit: result.baseCommit }));
}

async function deniedPaths(directory, stateRoot) {
  const home = homedir();
  const roots = [directory, stateRoot, process.env.CODEX_HOME || join(home, ".codex"), join(home, ".pi"),
    join(home, ".ssh"), join(home, ".aws"), join(home, ".config", "gcloud")];
  return [...new Set([...(await Promise.all(roots.map((path) => realpath(path).catch(() => resolve(path))))), ...roots.map((path) => resolve(path))])];
}

export async function factoryCommand([command, ...args], directory = process.cwd(), modelOverride) {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true, options: command === "work" ? { watch: { type: "boolean" } } : {},
  });
  const counts = { login: 0, logout: 0, "auth-status": 0, doctor: 0, work: 0, preview: 2, stage: 1 };
  if (!Object.hasOwn(counts, command) || positionals.length !== counts[command]) {
    throw new Error("Use factory login, logout, auth-status, doctor, work [--watch], preview <run-id> <directory>, or stage <run-id>.");
  }
  if (command === "login" || command === "logout" || command === "auth-status") {
    const { requireExternalState } = await import("./factory-state.mjs");
    requireExternalState(directory);
    const { loginPi, logoutPi, piModel } = await import("./factory-pi-auth.mjs");
    if (command === "login") return loginPi();
    if (command === "logout") return logoutPi();
    const pi = await piModel();
    console.log(JSON.stringify({ engine: "pi-durable", auth: pi.method, model: pi.model.modelId }));
    return;
  }
  const project = await readProject(directory);
  if (!project.factoryOwnerEmail) throw new Error("Set factoryOwnerEmail in this checkout's launch.json.");
  const { origin, request: client } = runnerClient();
  const connection = await client();
  if (connection.ok !== true || connection.instance !== project.instance) {
    throw new Error("The factory URL and token do not match this checkout's launch.json instance.");
  }
  if (command === "preview") return preview(directory, client, ...positionals);
  if (command === "stage") return stage(directory, client, ...positionals);
  const engine = process.env.FACTORY_ENGINE || "pi-durable";
  if (!["pi-durable", "codex"].includes(engine)) throw new Error("Set FACTORY_ENGINE to pi-durable or codex.");
  const state = engine === "pi-durable" ? await import("./factory-state.mjs") : null;
  state?.requireExternalState(directory);
  const model = state ? (modelOverride ?? await (await import("./factory-pi-auth.mjs")).piModel()) : null;
  const denied = state ? await deniedPaths(directory, state.factoryStateDir()) : [];
  if (command === "doctor") {
    const snapshot = await mkdtemp(join(tmpdir(), "saas-factory-doctor-"));
    try {
      const [baseCommit, agent, check] = await Promise.all([
        gitHead(directory), run(directory, "codex", ["--version"]), sandbox(snapshot, ["bun", "--version"], undefined, denied),
      ]);
      if (agent.status !== 0 || check.status !== 0) throw new Error(`Factory preflight failed. ${commandOutput(check, 900)}`);
      console.log(JSON.stringify({
        baseCommit, engine, ...(model ? { auth: model.method, model: model.model.modelId } : {}),
        codex: agent.stdout.toString().trim(), bun: check.stdout.toString().trim(), connected: true,
      }));
    } finally {
      await rm(snapshot, { recursive: true, force: true });
    }
    return;
  }
  if (!state) return work(directory, client, values.watch);
  const host = await state.openRunnerState(await realpath(directory), project.instance, origin);
  const stop = new AbortController();
  const interrupt = () => stop.abort(new Error("Factory runner stopped. Restart it to resume its saved attempt."));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    await work(directory, client, values.watch, { state, model, host, denied, stop: stop.signal });
  } catch (error) {
    if (!stop.signal.aborted) throw error;
    console.error(stop.signal.reason.message);
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    host.close();
  }
}
