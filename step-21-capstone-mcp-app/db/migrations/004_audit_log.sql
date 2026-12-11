-- 004: the audit log (step 16): who called which tool, when, and how it ended.
--
-- One row per tools/call, written by the tool guard (src/guard.ts) through the
-- same tenant transaction as every other write. It NEVER holds the arguments,
-- the result, a token, a secret or personal data (book lesson 18.16).
-- Append-only for the Worker: a compromised tool can't erase its own trail.

CREATE TABLE audit_log (
  org_id      text        NOT NULL,
  id          bigint      GENERATED ALWAYS AS IDENTITY,
  at          timestamptz NOT NULL DEFAULT now(),
  user_id     text        NOT NULL CHECK (char_length(user_id) <= 128),
  client_id   text        NOT NULL CHECK (char_length(client_id) <= 512),
  request_id  text        NOT NULL CHECK (char_length(request_id) <= 64),
  tool        text        NOT NULL CHECK (tool ~ '^[a-z0-9_]{1,64}$'),
  outcome     text        NOT NULL CHECK (outcome IN ('ok', 'error', 'confirmation_requested', 'confirmation_declined', 'confirmation_refused', 'limit_reached')),
  duration_ms integer     NOT NULL CHECK (duration_ms >= 0),
  PRIMARY KEY (org_id, id)
);

CREATE INDEX audit_log_recent ON audit_log (org_id, at DESC);

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON audit_log TO stockroom_app;
DO $$
BEGIN
  EXECUTE format('GRANT USAGE ON SEQUENCE %s TO stockroom_app', pg_get_serial_sequence('public.audit_log', 'id'));
END;
$$;
REVOKE TRUNCATE ON audit_log FROM PUBLIC, CURRENT_USER;
