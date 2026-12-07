-- 006: the connector role the Worker uses, and who created an order.
--
-- Two roles (book lesson 19.8):
--   - the OWNER (neondb_owner on Neon) owns the tables and runs these
--     migrations and the seed script. The Worker never uses it.
--   - the CONNECTOR, stockroom_app, is what Hyperdrive logs in as. It can read
--     the business tables and record new orders, and nothing else: it cannot
--     change the schema, update or delete rows, truncate, or skip row-level
--     security.
--
-- Why in SQL and not in the Neon console: a role made in the console or API
-- joins neon_superuser and gets BYPASSRLS, which skips every policy. Here it
-- is created with NOBYPASSRLS, and test/security.test.ts fails if that ever
-- changes.
--
-- No password here: this file is in git. `npm run neon:connector -- dev|prod`
-- sets the password from the git-ignored .env, once per branch (Neon role
-- passwords are per branch). Roles belong to the whole Postgres instance, so
-- the role is only created when it is missing.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

-- Who recorded an order (the signed-in user's id from the token), and when.
-- Imported orders have no creator, so the column allows NULL.
ALTER TABLE orders ADD COLUMN created_by text;
ALTER TABLE orders ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();

-- Least privilege: only what the tools need.
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;
GRANT SELECT ON categories, products, customers TO stockroom_app;
GRANT SELECT, INSERT ON orders, order_items TO stockroom_app;
-- compare_designs reads the original spreadsheet (read-only).
GRANT SELECT ON staging.flat_sales TO stockroom_app;

-- New orders take their order_id from the identity sequence.
DO $$
BEGIN
  EXECUTE format('GRANT USAGE ON SEQUENCE %s TO stockroom_app', pg_get_serial_sequence('public.orders', 'order_id'));
END
$$;
