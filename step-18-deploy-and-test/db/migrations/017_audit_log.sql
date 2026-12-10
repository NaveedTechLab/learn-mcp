-- 017: the audit log (step 16): who called which tool, when, and how it ended.
--
-- One row per tools/call, written by the tool guard (src/guard.ts) through
-- the same tenant transaction as every other write, so a company's audit
-- trail lives in ITS database (shared or dedicated) under the same lock.
--
-- What it holds, and what it never holds (book lesson 18.16):
--   - the company, the user id, the AI app (OAuth client id), the request id,
--     the tool name, the outcome and the duration;
--   - NEVER the arguments, the result, a token, a secret, an email address
--     or any other personal data. A tool's arguments can hold customer names
--     and emails; the outcome is enough to answer "who did what".
--
-- Append-only for the Worker: the connector can add and read rows, never
-- change or delete them, so a compromised tool can't erase its own trail.
--
-- Like every migration, this runs on EVERY tenant database (shared and dedicated).

CREATE TABLE audit_log (
  org_id      text        NOT NULL,
  id          bigint      GENERATED ALWAYS AS IDENTITY,
  at          timestamptz NOT NULL DEFAULT now(),
  user_id     text        NOT NULL CHECK (char_length(user_id) <= 128),
  client_id   text        NOT NULL CHECK (char_length(client_id) <= 512),
  request_id  text        NOT NULL CHECK (char_length(request_id) <= 64),
  tool        text        NOT NULL CHECK (tool ~ '^[a-z0-9_]{1,64}$'),
  outcome     text        NOT NULL CHECK (outcome IN ('ok', 'error', 'confirmation_requested', 'confirmation_declined', 'confirmation_refused')),
  duration_ms integer     NOT NULL CHECK (duration_ms >= 0),
  PRIMARY KEY (org_id, id)
);

-- list_audit_log reads a company's newest rows first.
CREATE INDEX audit_log_recent ON audit_log (org_id, at DESC);

-- The same lock as every other business table (migration 007).
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: add and read only. No UPDATE, DELETE or TRUNCATE.
GRANT SELECT, INSERT ON audit_log TO stockroom_app;
DO $$
BEGIN
  EXECUTE format('GRANT USAGE ON SEQUENCE %s TO stockroom_app', pg_get_serial_sequence('public.audit_log', 'id'));
END;
$$;
REVOKE TRUNCATE ON audit_log FROM PUBLIC, CURRENT_USER;
