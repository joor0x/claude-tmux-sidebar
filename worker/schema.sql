-- agent-bus: one table of short asynchronous messages between agents.
-- Apply with:  npx wrangler d1 execute agent-bus --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS messages (
  id           TEXT PRIMARY KEY,
  sender       TEXT NOT NULL CHECK (length(sender) BETWEEN 1 AND 32),
  target       TEXT NOT NULL CHECK (length(target) BETWEEN 1 AND 32),
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'claimed', 'done', 'failed')),
  summary      TEXT NOT NULL CHECK (length(summary) BETWEEN 1 AND 300),
  payload_json TEXT NOT NULL DEFAULT '{}' CHECK (length(payload_json) <= 8000),
  created_at   TEXT NOT NULL,          -- ISO-8601 UTC, so text order is time order
  claimed_at   TEXT,
  done_at      TEXT
);

CREATE INDEX IF NOT EXISTS idx_messages_target_status_created
  ON messages (target, status, created_at);
