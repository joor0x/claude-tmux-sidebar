-- Adds reply correlation to a database created before `reply_to` existed.
-- Run once (a second run fails with "duplicate column name", which is harmless):
--   npx wrangler d1 execute agent-bus --remote --file=migrations/0001_reply_to.sql

ALTER TABLE messages ADD COLUMN reply_to TEXT;

CREATE INDEX IF NOT EXISTS idx_messages_reply_to ON messages (reply_to);
