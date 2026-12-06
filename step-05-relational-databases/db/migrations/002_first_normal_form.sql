-- 002: first normal form (1NF).
--
-- Rule: every cell holds ONE value, and there are no repeating groups.
-- What breaks it in staging.flat_sales: product, category_code, unit_price and
-- quantity, where some rows hold a list ("Yoga Mat; Skipping Rope", "10; 24").
-- You cannot SUM a quantity of "10; 24", and you cannot find every Yoga Mat
-- sale with product = 'Yoga Mat'.
--
-- Fix: split each list into its own row, and give values real types (numeric
-- prices, integer quantities). Each row is now one product on one order, so
-- the key is (org_id, order_no, product_name).

CREATE TABLE staging.sales_1nf (
  org_id         text          NOT NULL,
  order_no       text          NOT NULL,
  product_name   text          NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  category_code  text          NOT NULL,
  category_name  text          NOT NULL,
  unit_price     numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity       integer       NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_no, product_name)
);

-- unnest(a, b, c, d) walks the four lists side by side, so the 2nd product is
-- paired with the 2nd price and the 2nd quantity. A row with one value per
-- cell simply becomes one row.
INSERT INTO staging.sales_1nf
  (org_id, order_no, product_name, order_date, customer_name, customer_email, customer_city,
   category_code, category_name, unit_price, quantity)
SELECT
  f.org_id, f.order_no, trim(item.product), f.order_date, f.customer_name, f.customer_email,
  f.customer_city, trim(item.category_code), f.category_name,
  trim(item.unit_price)::numeric(10,2), trim(item.quantity)::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product, ';'),
  string_to_array(f.category_code, ';'),
  string_to_array(f.unit_price, ';'),
  string_to_array(f.quantity, ';')
) AS item (product, category_code, unit_price, quantity);
