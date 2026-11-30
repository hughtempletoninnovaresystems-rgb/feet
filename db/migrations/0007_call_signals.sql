-- Short-lived WebRTC signalling messages for peer-to-peer video calls (Cloudflare TURN transport).
-- Messages carry only connection setup data (session descriptions and ICE candidates); no media.
-- Rows are deleted with their call and pruned by db/maintenance.sql.

CREATE TABLE IF NOT EXISTS call_signals (
  id bigserial PRIMARY KEY,
  call_id uuid NOT NULL REFERENCES live_calls(id) ON DELETE CASCADE,
  from_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('ready', 'offer', 'answer', 'candidate', 'hangup')),
  session_id bigint,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(payload) <= 8192),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS call_signals_call_idx ON call_signals(call_id, id);
CREATE INDEX IF NOT EXISTS call_signals_created_idx ON call_signals(created_at);
