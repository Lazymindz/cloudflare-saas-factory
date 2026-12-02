import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const probe = `
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { runPiAgent } from ${JSON.stringify(new URL("../bin/factory-pi.mjs", import.meta.url).href)};

const [state, directory, mode] = process.argv.slice(1);
const faux = fauxProvider({ provider: "faux", tokensPerSecond: 10000 });
const models = createModels();
models.setProvider(faux.provider);
if (mode === "start") {
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("write_file", {
      path: "public/reading-list.html", expectedSha256: "missing", content: "<h1>Reading list</h1>\\n",
    })], { stopReason: "toolUse" }),
    async () => {
      await writeFile(join(state, "after-tool"), "");
      await wait(60_000);
      return fauxAssistantMessage("Unreachable response");
    },
  ]);
} else {
  faux.setResponses([
    async ({ messages }) => {
      if (!messages.some((message) => message.role === "toolResult" && message.toolName === "write_file")) {
        throw new Error("The resumed run lost its committed tool result.");
      }
      return fauxAssistantMessage("The reading list is ready for review.");
    },
  ]);
}
const summary = await runPiAgent({
  directory, state, requestId: "factory-test-attempt", prompt: "Add the reading list screen.",
  models, model: { provider: "faux", modelId: faux.getModel().id },
});
console.log(summary);
`;

function child(state, directory, mode) {
  const subprocess = spawn("node", ["--input-type=module", "-e", probe, state, directory, mode], {
    cwd: new URL("../", import.meta.url), stdio: ["ignore", "pipe", "pipe"], env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_NO_WARNINGS: "1",
    },
  });
  const output = { stdout: "", stderr: "" };
  subprocess.stdout.on("data", (chunk) => { output.stdout += chunk; });
  subprocess.stderr.on("data", (chunk) => { output.stderr += chunk; });
  return { subprocess, output, done: once(subprocess, "close") };
}

test("Pi Durable resumes a coding attempt after SIGKILL with its committed source change", async () => {
  const state = await mkdtemp(join(tmpdir(), "factory-pi-test-"));
  const directory = join(state, "repo");
  await mkdir(directory);
  await writeFile(join(directory, "AGENTS.md"), "Put UI changes in public/.\n");
  const first = child(state, directory, "start");
  let second;
  let finished = false;
  try {
    for (let attempt = 0; attempt < 160; attempt++) {
      const ready = await readFile(join(state, "after-tool")).then(() => true, () => false);
      if (ready) { finished = true; break; }
      if (first.subprocess.exitCode !== null) break;
      await wait(50);
    }
    if (!finished) throw new Error(first.output.stderr || "Pi did not reach its committed tool result.");
    first.subprocess.kill("SIGKILL");
    expect((await first.done)[1]).toBe("SIGKILL");
    second = child(state, directory, "resume");
    const completed = await Promise.race([second.done, wait(12_000, null, { ref: false })]);
    if (completed?.[0] !== 0) throw new Error(second.output.stderr || "Pi restart failed or timed out.");
    expect(second.output.stdout.trim()).toBe("The reading list is ready for review.");
    expect(await readFile(join(directory, "public/reading-list.html"), "utf8")).toBe("<h1>Reading list</h1>\n");
  } finally {
    for (const running of [first, second]) {
      if (running && running.subprocess.exitCode === null) {
        running.subprocess.kill("SIGKILL");
        await running.done;
      }
    }
    await rm(state, { recursive: true, force: true });
  }
}, 24_000);
