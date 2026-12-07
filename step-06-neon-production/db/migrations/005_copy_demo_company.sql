-- 005: a function that copies the demo company's data into a real company.
--
-- The sample data belongs to 'demo-stockroom', which no one can sign in to.
-- `npm run neon:seed-company -- <orgId>` calls this so your own signed-in
-- company sees the same sales. It copies the spreadsheet (for compare_designs)
-- and the normalized tables, keeping the same ids: the company is part of
-- every key, so the same ids in two companies never collide.
--
-- It never overwrites: if the company already has data it does nothing and
-- returns 0. Otherwise it returns the number of orders copied.

CREATE FUNCTION copy_demo_company(target_org text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  demo   constant text := 'demo-stockroom';
  copied integer;
BEGIN
  IF target_org IS NULL OR length(target_org) = 0 OR target_org = demo THEN
    RAISE EXCEPTION 'copy_demo_company needs a real company id, not %', coalesce(target_org, 'NULL');
  END IF;
  IF EXISTS (SELECT 1 FROM customers WHERE org_id = target_org)
     OR EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = target_org) THEN
    RETURN 0;
  END IF;

  INSERT INTO staging.flat_sales
    (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
     product, category_code, category_name, unit_price, quantity)
  SELECT target_org, row_no, order_no, order_date, customer_name, customer_email, customer_city,
         product, category_code, category_name, unit_price, quantity
  FROM staging.flat_sales WHERE org_id = demo;

  -- Parents before children, so every foreign key finds its row.
  INSERT INTO categories (org_id, category_id, code, name)
  SELECT target_org, category_id, code, name FROM categories WHERE org_id = demo;

  INSERT INTO products (org_id, product_id, name, category_id, list_price)
  SELECT target_org, product_id, name, category_id, list_price FROM products WHERE org_id = demo;

  INSERT INTO customers (org_id, customer_id, name, email, city)
  SELECT target_org, customer_id, name, email, city FROM customers WHERE org_id = demo;

  INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date)
  SELECT target_org, order_id, order_no, customer_id, order_date FROM orders WHERE org_id = demo;

  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT target_org, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = demo;

  SELECT count(*) INTO copied FROM orders WHERE org_id = target_org;
  RETURN copied;
END;
$$;
