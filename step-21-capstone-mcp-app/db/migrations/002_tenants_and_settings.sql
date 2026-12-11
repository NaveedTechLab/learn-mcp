-- 002: where each company's data lives, and each company's own settings.
--
-- tenants: one row per company that is NOT on the shared tier. Stockroom
--   Inventory starts with the shared tier only (NOTES.md: the enterprise tier
--   is an extra we left out), so this table stays empty. It is kept because
--   the tenant router reads it on every request, and a dedicated database
--   can be added later without changing any tool.
-- company_settings: per-company rules without per-company code (book lesson
--   19.11). A company with no row uses the defaults in src/settings.ts.
CREATE TABLE tenants (
  org_id     text        PRIMARY KEY,
  tier       text        NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  db_binding text        NOT NULL CHECK (db_binding ~ '^HYPERDRIVE(_[A-Z0-9]+)?$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((tier = 'shared') = (db_binding = 'HYPERDRIVE'))
);

CREATE TABLE company_settings (
  org_id                text          PRIMARY KEY,
  currency              text          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- A purchase order whose total is at or above this needs a manager's approval.
  po_approval_threshold numeric(14,2) NOT NULL CHECK (po_approval_threshold >= 0),
  updated_by            text          NOT NULL,
  updated_at            timestamptz   NOT NULL DEFAULT now()
);

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT ON tenants TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;

-- No TRUNCATE for anyone: row-level security does not apply to it.
REVOKE TRUNCATE ON tenants, company_settings FROM PUBLIC, CURRENT_USER;
