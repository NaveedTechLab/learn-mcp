-- 008: where each company's data lives, and each company's own settings.
--
-- This file runs on EVERY tenant database (npm run neon:migrate applies all
-- migrations to the shared database and to each dedicated database), so all
-- of them always have the same schema (book lesson 19.6).
--
-- tenants: one row per company that is NOT on the default placement.
--   A company with no row here is a shared-tier company: its rows live in the
--   shared tables, kept apart by row-level security.
--   A "dedicated" company's business rows live in their own database, reached
--   through their own Hyperdrive config, named by db_binding. The Worker only
--   accepts binding names from its allow-list (src/tenant-databases.ts), so a
--   bad row can never point a company at an arbitrary database.
--   Only the SHARED database's tenants table is read (by the tenant router);
--   the copies in dedicated databases stay empty.
--   Only the owner writes this table (npm run tenant:set-tier).
CREATE TABLE tenants (
  org_id     text        PRIMARY KEY,
  tier       text        NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  db_binding text        NOT NULL CHECK (db_binding ~ '^HYPERDRIVE(_[A-Z0-9]+)?$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A shared company uses the shared binding; a dedicated one never does.
  CHECK ((tier = 'shared') = (db_binding = 'HYPERDRIVE'))
);

-- company_settings: per-company rules without per-company code (book lesson
-- 19.11). A company with no row uses the defaults in src/settings.ts.
CREATE TABLE company_settings (
  org_id            text          PRIMARY KEY,
  currency          text          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start smallint      NOT NULL CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold   numeric(14,2) NOT NULL CHECK (sales_threshold >= 0),
  updated_by        text          NOT NULL,
  updated_at        timestamptz   NOT NULL DEFAULT now()
);

-- The same lock as every other business table (migration 007).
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

-- Least privilege: the connector may READ its own company's placement (never
-- change it), and read, create and change its own company's settings.
GRANT SELECT ON tenants TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;

-- No TRUNCATE for anyone (row-level security does not apply to it).
REVOKE TRUNCATE ON tenants, company_settings FROM PUBLIC, CURRENT_USER;
