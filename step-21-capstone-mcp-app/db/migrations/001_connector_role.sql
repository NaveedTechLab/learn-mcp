-- 001: the connector role the Worker uses (book lesson 19.8).
--
-- Two roles:
--   - the OWNER (neondb_owner on Neon) owns the tables and runs these
--     migrations and the seed script. The Worker never uses it.
--   - the CONNECTOR, stockroom_app, is what Hyperdrive logs in as. Each later
--     migration grants it only what the tools need: it can never change the
--     schema, truncate, or skip row-level security.
--
-- Why in SQL and not in the Neon console: a role made in the console or API
-- joins neon_superuser and gets BYPASSRLS, which skips every policy. Here it
-- is created with NOBYPASSRLS, and test/security.test.ts fails if that ever
-- changes.
--
-- No password here: this file is in git. `npm run neon:connector -- dev|staging|prod`
-- sets it from the git-ignored .env, once per branch (Neon passwords are per branch).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO stockroom_app;
