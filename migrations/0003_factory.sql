CREATE TABLE factory_tasks (
  id TEXT NOT NULL PRIMARY KEY,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  acceptance TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE factory_runs (
  id TEXT NOT NULL PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES factory_tasks(id),
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'review', 'approved', 'changes_requested', 'failed')),
  feedback TEXT NOT NULL DEFAULT '',
  queued_at INTEGER NOT NULL,
  started_at INTEGER,
  lease_until INTEGER,
  finished_at INTEGER,
  decided_at INTEGER,
  review_note TEXT NOT NULL DEFAULT '',
  base_commit TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  checks TEXT NOT NULL DEFAULT '',
  patch TEXT NOT NULL DEFAULT '',
  UNIQUE (task_id, attempt)
);

CREATE INDEX factory_queue ON factory_runs (queued_at, id) WHERE status = 'queued';
CREATE INDEX factory_leases ON factory_runs (lease_until) WHERE status = 'running';
