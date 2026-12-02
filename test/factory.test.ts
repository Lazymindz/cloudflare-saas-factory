import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import type { Env } from "../src/auth";
import { factoryOwner, factoryRunner, ownsFactory } from "../src/factory";

const email = "owner@example.com";
const token = "a".repeat(64);
const version = "b".repeat(40);
const migration = readFileSync(new URL("../migrations/0003_factory.sql", import.meta.url), "utf8");
const runnerMigration = readFileSync(new URL("../migrations/0004_factory_runner.sql", import.meta.url), "utf8");
let database: Database;

afterEach(() => database?.close());

function fixture() {
  database = new Database(":memory:");
  database.exec(migration);
  database.exec(runnerMigration);
  type Param = string | number | null;
  type Statement = { all(): Promise<{ results: unknown[] }> };
  function statement(sql: string, params: Param[] = []) {
    return {
      bind: (...values: Param[]) => statement(sql, values),
      first: async () => database.query(sql).get(...params),
      all: async () => ({ results: database.query(sql).all(...params) }),
    };
  }
  const DB = {
    prepare: statement,
    batch: async (statements: Statement[]) => {
      database.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.all());
        database.exec("COMMIT");
        return results;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  const env = { DB, FACTORY_OWNER_EMAIL: email, FACTORY_INSTANCE: "789abcde", FACTORY_RUNNER_TOKEN: token } as Env;
  const app = new Hono<{ Bindings: Env; Variables: { user: { id: string; email: string } } }>();
  app.use("/owner/*", async (c, next) => {
    c.set("user", { id: "verified-user", email: c.req.header("X-Test-User") ?? "" });
    await next();
  });
  app.route("/owner", factoryOwner);
  app.route("/runner", factoryRunner);

  function call(path: string, headers: Record<string, string>, body?: unknown) {
    return app.request(path, body === undefined ? { headers } : {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
    }, env);
  }
  const owner = (path: string, body?: unknown) => call(`/owner${path}`, { "X-Test-User": email }, body);
  const runner = (path: string, body?: unknown) => call(`/runner${path}`, { Authorization: `Bearer ${token}` }, body);
  const queue = (title: string) => owner("/tasks", {
    title, brief: "Change the factory's empty state", acceptance: "Show the new message",
  });
  return { env, owner, runner, queue, call };
}

const candidate = {
  status: "review", baseCommit: version, summary: "Added a message.",
  checks: "Type check: passed\nTests: passed",
  patch: "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n",
};

type Claimed = { run: { id: string; taskId: string; attempt: number; feedback: string } };
type Listed = { tasks: { id: string; status: string }[] };
type History = { runs: { status: string }[] };

async function payload<T>(response: Response) {
  return await response.json() as T;
}

test("owner approval and feedback stay separate from a runner's lease and immutable result", async () => {
  const { env, owner, runner, queue, call } = fixture();
  expect(ownsFactory(env, email.toUpperCase())).toBe(true);
  expect(ownsFactory({ ...env, FACTORY_INSTANCE: undefined }, email)).toBe(false);
  expect((await call("/owner/tasks", { "X-Test-User": "reader@example.com" })).status).toBe(404);
  expect((await call("/runner/claim", { "X-Test-User": email }, {})).status).toBe(401);
  expect(await (await runner("")).json()).toEqual({ ok: true, instance: "789abcde" });

  const created = await queue("Improve this software factory");
  expect(created.status).toBe(201);
  const { id } = await payload<{ id: string }>(created);
  const claim = await runner("/claim", {});
  const { run } = await payload<Claimed>(claim);
  expect(run.taskId).toBe(id);
  expect((await runner("/claim", {})).status).toBe(204);
  expect((await runner(`/runs/${run.id}/result`, candidate)).status).toBe(200);
  const decisionPath = `/runs/${run.id}/decision`;
  expect((await runner(decisionPath, { decision: "approved" })).status).toBe(404);
  expect((await owner(decisionPath, { decision: "changes_requested", note: "  " })).status).toBe(400);
  expect((await owner(decisionPath, { decision: "changes_requested", note: "Use plain text." })).status).toBe(200);
  expect((await runner(`/runs/${run.id}/result`, candidate)).status).toBe(200);
  expect((await runner(`/runs/${run.id}/result`, { ...candidate, summary: "Changed." })).status).toBe(409);

  expect((await owner(`/tasks/${id}/retry`, {})).status).toBe(201);
  expect((await owner(`/tasks/${id}/retry`, {})).status).toBe(409);
  const next = await payload<Claimed>(await runner("/claim", {}));
  expect(next.run.id).not.toBe(run.id);
  expect(next.run.attempt).toBe(2);
  expect(next.run.feedback).toBe("Use plain text.");
  expect((await runner(`/runs/${next.run.id}/result`, candidate)).status).toBe(200);
  expect((await owner(`/runs/${next.run.id}/decision`, { decision: "approved" })).status).toBe(200);
  expect((await payload<History>(await owner(`/tasks/${id}`))).runs.map((run) => run.status))
    .toEqual(["approved", "changes_requested"]);
});

test("an expired attempt can be retried without accepting a late result", async () => {
  const { owner, runner, queue } = fixture();
  const { id } = await payload<{ id: string }>(await queue("A leased task"));
  const { run } = await payload<Claimed>(await runner("/claim", {}));
  await queue("Another task waits");
  expect((await runner("/claim", {})).status).toBe(204);
  database.query("UPDATE factory_runs SET lease_until = 0 WHERE id = ?").run(run.id);
  const { tasks } = await payload<Listed>(await owner("/tasks"));
  expect(tasks.find((task) => task.id === id)?.status).toBe("failed");
  expect((await runner(`/runs/${run.id}/result`, candidate)).status).toBe(409);
  expect((await owner(`/tasks/${id}/retry`, {})).status).toBe(201);
  const { runs } = await payload<History>(await owner(`/tasks/${id}`));
  expect(runs.map((attempt) => attempt.status)).toEqual(["queued", "failed"]);
});

test("a durable runner resumes its own attempt and renews its lease after restart", async () => {
  const { owner, runner, queue } = fixture();
  const runnerId = "11111111-1111-4111-8111-111111111111";
  const otherRunner = "22222222-2222-4222-8222-222222222222";
  const { id } = await payload<{ id: string }>(await queue("Resume this idea"));
  const original = await payload<Claimed>(await runner("/claim", { runnerId }));
  await queue("A second idea");
  expect((await runner("/claim", { runnerId: otherRunner })).status).toBe(204);
  expect((await runner(`/runs/${original.run.id}/lease`, { runnerId: otherRunner })).status).toBe(409);
  expect((await runner(`/runs/${original.run.id}/lease`, { runnerId })).status).toBe(200);
  expect((await runner(`/runs/${original.run.id}/result`, candidate)).status).toBe(409);
  database.query("UPDATE factory_runs SET lease_until = 0 WHERE id = ?").run(original.run.id);
  const resumed = await payload<Claimed>(await runner("/claim", { runnerId, resumeId: original.run.id }));
  expect(resumed.run.id).toBe(original.run.id);
  expect(resumed.run.attempt).toBe(1);
  expect((await runner(`/runs/${resumed.run.id}/result`, { ...candidate, runnerId })).status).toBe(200);
  expect((await runner(`/runs/${resumed.run.id}/result`, { ...candidate, runnerId })).status).toBe(200);
  expect((await runner("/claim", { runnerId, resumeId: resumed.run.id })).status).toBe(204);
  const { runs } = await payload<History>(await owner(`/tasks/${id}`));
  expect(runs.map((attempt) => attempt.status)).toEqual(["review"]);
});
