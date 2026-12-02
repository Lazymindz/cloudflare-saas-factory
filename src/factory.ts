import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Env } from "./auth";

type App = { Bindings: Env; Variables: { user: { id: string; email: string } } };
type Run = {
  id: string; taskId: string; attempt: number; status: string; queuedAt: number;
  startedAt: number | null; leaseUntil: number | null; finishedAt: number | null;
  decidedAt: number | null; reviewNote: string; baseCommit: string; summary: string; checks: string;
};
type Task = { id: string; title: string; brief: string; acceptance: string; createdAt: number };

export const factoryOwner = new Hono<App>();
export const factoryRunner = new Hono<App>();
const LEASE_MS = 30 * 60 * 1000;
const PATCH_BYTES = 96 * 1024;
const encoder = new TextEncoder();
const runFields = `id, task_id AS taskId, attempt, status, queued_at AS queuedAt,
  started_at AS startedAt, lease_until AS leaseUntil, finished_at AS finishedAt,
  decided_at AS decidedAt, review_note AS reviewNote, base_commit AS baseCommit, summary, checks`;
const taskFields = "id, title, brief, acceptance, created_at AS createdAt";

function runnerSecret(env: Env) {
  return env.FACTORY_OWNER_EMAIL && /^[a-f0-9]{8}$/.test(env.FACTORY_INSTANCE ?? "") &&
    env.FACTORY_RUNNER_TOKEN && /^[a-f0-9]{64}$/.test(env.FACTORY_RUNNER_TOKEN)
    ? env.FACTORY_RUNNER_TOKEN : null;
}

export function ownsFactory(env: Env, email: string) {
  return Boolean(runnerSecret(env) && env.FACTORY_OWNER_EMAIL?.trim().toLowerCase() === email.trim().toLowerCase());
}

async function runnerAuthorized(env: Env, header?: string) {
  const secret = runnerSecret(env);
  if (!secret || !header || !/^Bearer [a-f0-9]{64}$/.test(header)) return false;
  const supplied = header.slice(7);
  const digests = await Promise.all([secret, supplied].map((value) =>
    crypto.subtle.digest("SHA-256", encoder.encode(value)).then((buffer) => new Uint8Array(buffer))));
  return digests[0].reduce((different, byte, i) => different | (byte ^ digests[1][i]), 0) === 0;
}

function validId(id: string) {
  return /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !value.includes("\u0000");
}

function atCurrentStatus<T extends Run>(run: T, now: number): T {
  if (run.status !== "running" || (run.leaseUntil ?? Infinity) > now) return run;
  return { ...run, status: "failed", summary: "Runner lease expired. Queue a new attempt to retry." };
}

async function readRun(db: D1Database, id: string) {
  return db.prepare(`SELECT ${runFields}, patch FROM factory_runs WHERE id = ?`)
    .bind(id).first<Run & { patch: string }>();
}

factoryOwner.use("*", async (c, next) => {
  if (!ownsFactory(c.env, c.get("user").email)) return c.json({ error: "Not found." }, 404);
  await next();
});

factoryOwner.get("/tasks", async (c) => {
  const rawCursor = c.req.query("before");
  const before = rawCursor === undefined ? Number.MAX_SAFE_INTEGER : Number(rawCursor);
  if (!Number.isSafeInteger(before) || before < 1) return c.json({ error: "Invalid task cursor." }, 400);
  const now = Date.now();
  const { results } = await c.env.DB.prepare(`
    SELECT t.rowid AS cursor, t.id, t.title, t.created_at AS createdAt,
      r.attempt, CASE WHEN r.status = 'running' AND r.lease_until <= ? THEN 'failed' ELSE r.status END AS status
    FROM factory_tasks t
    JOIN factory_runs r ON r.id = (
      SELECT id FROM factory_runs WHERE task_id = t.id ORDER BY attempt DESC LIMIT 1
    )
    WHERE t.rowid < ? ORDER BY t.rowid DESC LIMIT 31
  `).bind(now, before).all<{ cursor: number; id: string; title: string; createdAt: number; attempt: number; status: string }>();
  const page = results.slice(0, 30);
  return c.json({
    tasks: page.map(({ cursor: _, ...task }) => task),
    nextCursor: results.length > page.length ? page.at(-1)?.cursor : null,
  });
});

factoryOwner.post("/tasks", bodyLimit({ maxSize: 70 * 1024 }), async (c) => {
  const input = await c.req.json().catch(() => null);
  if (!validText(input?.title, 120) || !input.title.trim() ||
      !validText(input?.brief, 6000) || !input.brief.trim() ||
      !validText(input?.acceptance, 3000) || !input.acceptance.trim()) {
    return c.json({ error: "Provide a title, a brief, and acceptance criteria." }, 400);
  }
  const id = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare("INSERT INTO factory_tasks (id, title, brief, acceptance, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(id, input.title.trim(), input.brief.trim(), input.acceptance.trim(), now),
    c.env.DB.prepare("INSERT INTO factory_runs (id, task_id, attempt, status, queued_at) VALUES (?, ?, 1, 'queued', ?)")
      .bind(runId, id, now),
  ]);
  return c.json({ id }, 201);
});

factoryOwner.get("/tasks/:id", async (c) => {
  const id = c.req.param("id");
  if (!validId(id)) return c.json({ error: "Task not found." }, 404);
  const [taskResult, runsResult] = await c.env.DB.batch<Task | Run>([
    c.env.DB.prepare(`SELECT ${taskFields} FROM factory_tasks WHERE id = ?`).bind(id),
    c.env.DB.prepare(`SELECT ${runFields} FROM factory_runs WHERE task_id = ? ORDER BY attempt DESC`).bind(id),
  ]);
  if (!taskResult.results.length) return c.json({ error: "Task not found." }, 404);
  const now = Date.now();
  return c.json({ task: taskResult.results[0], runs: (runsResult.results as Run[]).map((run) => atCurrentStatus(run, now)) });
});

async function runResponse(c: Context<App>) {
  const id = c.req.param("id");
  const run = id && validId(id) ? await readRun(c.env.DB, id) : null;
  return run ? c.json({ run: atCurrentStatus(run, Date.now()) }) : c.json({ error: "Run not found." }, 404);
}

factoryOwner.get("/runs/:id", runResponse);

factoryOwner.post("/runs/:id/decision", bodyLimit({ maxSize: 16 * 1024 }), async (c) => {
  const input = await c.req.json().catch(() => null);
  const id = c.req.param("id");
  if (!validId(id)) return c.json({ error: "Run not found." }, 404);
  const note = input?.note ?? "";
  if (!["approved", "changes_requested"].includes(input?.decision) ||
      !validText(note, 2000) || (input.decision === "changes_requested" && !note.trim())) {
    return c.json({ error: "Choose a decision and explain any requested changes." }, 400);
  }
  const run = await c.env.DB.prepare(`
    UPDATE factory_runs SET status = ?, review_note = ?, decided_at = ?
    WHERE id = ? AND status = 'review' RETURNING id
  `).bind(input.decision, note.trim(), Date.now(), id).first<{ id: string }>();
  return run ? c.json(run) : c.json({ error: "This run is no longer awaiting review." }, 409);
});

factoryOwner.post("/tasks/:id/retry", async (c) => {
  const id = c.req.param("id");
  if (!validId(id)) return c.json({ error: "Task not found." }, 404);
  const now = Date.now();
  const runId = crypto.randomUUID();
  const [, inserted] = await c.env.DB.batch([
    c.env.DB.prepare(`
      UPDATE factory_runs SET status = 'failed', finished_at = ?, summary = 'Runner lease expired.'
      WHERE task_id = ? AND status = 'running' AND lease_until <= ?
    `).bind(now, id, now),
    c.env.DB.prepare(`
      INSERT INTO factory_runs (id, task_id, attempt, status, feedback, queued_at)
      SELECT ?, task_id, attempt + 1, 'queued', CASE WHEN status = 'changes_requested' THEN review_note ELSE feedback END, ?
      FROM factory_runs WHERE task_id = ?
        AND attempt = (SELECT max(attempt) FROM factory_runs WHERE task_id = ?)
        AND status IN ('failed', 'changes_requested')
      RETURNING id
    `).bind(runId, now, id, id),
  ]);
  return inserted.results.length ? c.json({ id: runId }, 201) : c.json({ error: "This task is not ready to retry." }, 409);
});

factoryRunner.use("*", async (c, next) => {
  if (!await runnerAuthorized(c.env, c.req.header("Authorization"))) {
    return c.json({ error: "Invalid factory runner credentials." }, 401);
  }
  await next();
});

factoryRunner.get("/", async (c) => {
  await c.env.DB.prepare("SELECT runner_id FROM factory_runs LIMIT 1").first();
  return c.json({ ok: true, instance: c.env.FACTORY_INSTANCE });
});
factoryRunner.get("/runs/:id", runResponse);

factoryRunner.post("/claim", bodyLimit({ maxSize: 2048 }), async (c) => {
  const input = await c.req.text();
  let runnerId = null;
  let resumeId = null;
  if (input) {
    const body = await Promise.resolve().then(() => JSON.parse(input)).catch(() => null);
    runnerId = body?.runnerId ?? null;
    resumeId = body?.resumeId ?? null;
    if (!body || Array.isArray(body) || typeof body !== "object" ||
        (runnerId !== null && (typeof runnerId !== "string" || !validId(runnerId))) ||
        (resumeId !== null && (!runnerId || typeof resumeId !== "string" || !validId(resumeId)))) {
      return c.json({ error: "Invalid factory runner identity." }, 400);
    }
  }
  const now = Date.now();
  const run = await c.env.DB.prepare(`
    UPDATE factory_runs SET status = 'running', started_at = coalesce(started_at, ?1),
      lease_until = ?2, runner_id = ?3
    WHERE id = (
      SELECT candidate.id FROM factory_runs AS candidate
      WHERE (?4 IS NULL AND candidate.status = 'queued')
        OR (candidate.runner_id = ?3 AND candidate.status = 'running' AND (?4 IS NULL OR candidate.id = ?4))
      ORDER BY candidate.status = 'running' DESC, candidate.queued_at, candidate.id LIMIT 1
    ) AND NOT EXISTS (
      SELECT 1 FROM factory_runs AS active
      WHERE active.status = 'running' AND active.lease_until > ?1 AND active.id <> factory_runs.id
    )
    RETURNING id, task_id AS taskId, attempt, feedback, lease_until AS leaseUntil
  `).bind(now, now + LEASE_MS, runnerId, resumeId)
    .first<{ id: string; taskId: string; attempt: number; feedback: string; leaseUntil: number }>();
  if (!run) return c.body(null, 204);
  const task = await c.env.DB.prepare(`SELECT ${taskFields} FROM factory_tasks WHERE id = ?`).bind(run.taskId).first<Task>();
  return c.json({ run, task });
});

factoryRunner.post("/runs/:id/lease", bodyLimit({ maxSize: 2048 }), async (c) => {
  const id = c.req.param("id");
  const input = await c.req.json().catch(() => null);
  if (!validId(id) || typeof input?.runnerId !== "string" || !validId(input.runnerId)) {
    return c.json({ error: "Invalid factory run or runner identity." }, 400);
  }
  const now = Date.now();
  const lease = await c.env.DB.prepare(`
    UPDATE factory_runs SET lease_until = ? WHERE id = ? AND runner_id = ?
      AND status = 'running' AND lease_until > ?
    RETURNING lease_until AS leaseUntil
  `).bind(now + LEASE_MS, id, input.runnerId, now).first<{ leaseUntil: number }>();
  return lease ? c.json(lease) : c.json({ error: "This run has no active lease for this runner." }, 409);
});

factoryRunner.post("/runs/:id/result", bodyLimit({ maxSize: 700 * 1024 }), async (c) => {
  const id = c.req.param("id");
  const input = await c.req.json().catch(() => null);
  const runnerId = input?.runnerId ?? null;
  if (!validId(id)) return c.json({ error: "Run not found." }, 404);
  if ((runnerId !== null && (typeof runnerId !== "string" || !validId(runnerId))) ||
      !["review", "failed"].includes(input?.status) ||
      !validText(input?.summary, 4000) || !validText(input?.checks, 8000) ||
      !validText(input?.patch, PATCH_BYTES) || encoder.encode(input.patch).byteLength > PATCH_BYTES ||
      !validText(input?.baseCommit, 64) ||
      (input.baseCommit !== "" && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.baseCommit)) ||
      (input.status === "review" && (!input.baseCommit || !input.checks.trim() || !input.patch.startsWith("diff --git ")))) {
    return c.json({ error: "Invalid factory result or patch exceeds 96 KiB." }, 400);
  }
  const now = Date.now();
  const run = await c.env.DB.prepare(`
    UPDATE factory_runs SET status = ?, base_commit = ?, summary = ?, checks = ?, patch = ?, finished_at = ?
    WHERE id = ? AND runner_id IS ? AND status = 'running' AND lease_until > ? RETURNING id
  `).bind(input.status, input.baseCommit, input.summary, input.checks, input.patch, now, id, runnerId, now).first<{ id: string }>();
  if (run) return c.json(run);
  // A runner can safely resend an identical result if the first response was lost.
  const saved = await c.env.DB.prepare(`SELECT ${runFields}, patch FROM factory_runs WHERE id = ? AND runner_id IS ?`)
    .bind(id, runnerId).first<Run & { patch: string }>();
  const sameArtifact = saved && saved.finishedAt !== null && saved.baseCommit === input.baseCommit
    && saved.summary === input.summary && saved.checks === input.checks && saved.patch === input.patch;
  const sameOutcome = saved?.status === input.status ||
    (input.status === "review" && ["approved", "changes_requested"].includes(saved?.status ?? ""));
  return sameArtifact && sameOutcome ? c.json({ id }) : c.json({ error: "This run has no active lease." }, 409);
});
