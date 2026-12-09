-- 007: row-level security on every business table (book lessons 19.8 and 19.9).
--
-- The tools already filter every query on org_id = <the caller's company>.
-- This is the second lock on the same door: Postgres itself hides other
-- companies' rows, even if a query forgets its filter.
--
--   ENABLE  turns the policies on.
--   FORCE   makes them apply to the table's OWNER too, so no role we connect
--           as skips them by accident (only a role with BYPASSRLS or a
--           superuser can, and the connector is neither).
--   USING       which rows a query may SEE (and update or delete).
--   WITH CHECK  which rows a query may WRITE: a row for another company is refused.
--
-- The company comes from app.tenant_id, set by forTenant() in src/db.ts with
--   set_config('app.tenant_id', <orgId from the verified token>, true)
-- The `true` makes it last for ONE transaction only, so a pooled connection
-- never carries one call's company into the next call (lesson 19.9).
-- current_setting('app.tenant_id', true) returns NULL when nothing is set,
-- and org_id = NULL is never true: a query with no company sees NO rows
-- (failing closed).
--
-- The policies are for all roles (PUBLIC), not only the connector. Because
-- of FORCE, the owner's seed script must set the company the same way: see
-- copy_demo_company below.

ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON categories
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON products
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customers
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON orders
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_items
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The staging tables hold the same sales, so they get the same lock.
ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.flat_sales
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.sales_1nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.sales_1nf FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.sales_1nf
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.orders_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.orders_2nf FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.orders_2nf
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.products_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.products_2nf FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.products_2nf
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.order_lines_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_2nf FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.order_lines_2nf
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Row-level security does not apply to TRUNCATE, which empties a table for
-- EVERY company at once. Neither role may do it (lesson 19.10).
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM PUBLIC, CURRENT_USER;

-- copy_demo_company, rewritten for row-level security. It reads the demo
-- company's rows AS the demo company, then writes them AS the target
-- company, each time through app.tenant_id, so it works whether or not the
-- role running it bypasses row-level security. SECURITY INVOKER (the default,
-- written out on purpose): it runs with the caller's rights, never the
-- owner's, and only the owner may call it.
CREATE OR REPLACE FUNCTION copy_demo_company(target_org text) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  demo     constant text := 'demo-stockroom';
  previous text := current_setting('app.tenant_id', true);
  copied   integer;
BEGIN
  IF target_org IS NULL OR length(target_org) = 0 OR target_org = demo THEN
    RAISE EXCEPTION 'copy_demo_company needs a real company id, not %', coalesce(target_org, 'NULL');
  END IF;

  -- 1. As the target company: does it already have data? Then do nothing.
  PERFORM set_config('app.tenant_id', target_org, true);
  IF EXISTS (SELECT 1 FROM customers WHERE org_id = target_org)
     OR EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = target_org) THEN
    PERFORM set_config('app.tenant_id', coalesce(previous, ''), true);
    RETURN 0;
  END IF;

  -- 2. As the demo company: read its rows into temporary tables.
  PERFORM set_config('app.tenant_id', demo, true);
  DROP TABLE IF EXISTS pg_temp.demo_flat, pg_temp.demo_categories, pg_temp.demo_products,
                       pg_temp.demo_customers, pg_temp.demo_orders, pg_temp.demo_items;
  CREATE TEMP TABLE demo_flat       ON COMMIT DROP AS SELECT * FROM staging.flat_sales WHERE org_id = demo;
  CREATE TEMP TABLE demo_categories ON COMMIT DROP AS SELECT * FROM categories WHERE org_id = demo;
  CREATE TEMP TABLE demo_products   ON COMMIT DROP AS SELECT * FROM products WHERE org_id = demo;
  CREATE TEMP TABLE demo_customers  ON COMMIT DROP AS SELECT * FROM customers WHERE org_id = demo;
  CREATE TEMP TABLE demo_orders     ON COMMIT DROP AS SELECT * FROM orders WHERE org_id = demo;
  CREATE TEMP TABLE demo_items      ON COMMIT DROP AS SELECT * FROM order_items WHERE org_id = demo;

  -- 3. As the target company: write the copies (WITH CHECK allows only these).
  PERFORM set_config('app.tenant_id', target_org, true);
  INSERT INTO staging.flat_sales
    (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
     product, category_code, category_name, unit_price, quantity)
  SELECT target_org, row_no, order_no, order_date, customer_name, customer_email, customer_city,
         product, category_code, category_name, unit_price, quantity
  FROM demo_flat;

  -- Parents before children, so every foreign key finds its row.
  INSERT INTO categories (org_id, category_id, code, name)
  SELECT target_org, category_id, code, name FROM demo_categories;
  INSERT INTO products (org_id, product_id, name, category_id, list_price)
  SELECT target_org, product_id, name, category_id, list_price FROM demo_products;
  INSERT INTO customers (org_id, customer_id, name, email, city)
  SELECT target_org, customer_id, name, email, city FROM demo_customers;
  INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date)
  SELECT target_org, order_id, order_no, customer_id, order_date FROM demo_orders;
  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT target_org, order_id, product_id, quantity, unit_price FROM demo_items;

  SELECT count(*) INTO copied FROM orders WHERE org_id = target_org;
  PERFORM set_config('app.tenant_id', coalesce(previous, ''), true);
  RETURN copied;
END;
$$;

-- Functions are executable by PUBLIC by default. This one is for the owner's
-- seed script only; the connector must not reach it.
REVOKE ALL ON FUNCTION copy_demo_company(text) FROM PUBLIC;
