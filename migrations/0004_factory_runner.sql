ALTER TABLE factory_runs ADD COLUMN runner_id TEXT;

CREATE INDEX factory_runner_recovery
  ON factory_runs (runner_id, started_at) WHERE status = 'running' AND runner_id IS NOT NULL;
