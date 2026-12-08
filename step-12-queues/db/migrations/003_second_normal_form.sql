-- 003: second normal form (2NF).
--
-- Rule: in a table with a composite key, every other column depends on the
-- WHOLE key, not on part of it.
-- What breaks it in staging.sales_1nf (key: org_id, order_no, product_name):
--   - order_date, customer_name, customer_email, customer_city depend on the
--     order alone (order_no), not on which product is on the line;
--   - category_code, category_name depend on the product alone (product_name).
-- Only quantity and unit_price depend on the whole key: this product on this order.
--
-- Fix: split into three tables, one per thing the facts describe.

-- Facts about one order.
CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_no       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_no)
);

-- Facts about one product.
CREATE TABLE staging.products_2nf (
  org_id        text          NOT NULL,
  product_name  text          NOT NULL,
  category_code text          NOT NULL,
  category_name text          NOT NULL,
  list_price    numeric(10,2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_name)
);

-- Facts about one product on one order: the only facts that need both.
CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_no     text          NOT NULL,
  product_name text          NOT NULL,
  quantity     integer       NOT NULL CHECK (quantity > 0),
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_no, product_name),
  FOREIGN KEY (org_id, order_no) REFERENCES staging.orders_2nf (org_id, order_no),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

-- Every line of an order repeats the same order facts, so one row per order
-- is enough. DISTINCT ON keeps the first row per order.
INSERT INTO staging.orders_2nf (org_id, order_no, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT ON (org_id, order_no)
  org_id, order_no, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_no;

-- One row per product. The spreadsheet disagrees with itself (two category
-- names, an old and a new price), so we choose: the category name used most
-- often, and the price on the most recent sale as the catalog (list) price.
INSERT INTO staging.products_2nf (org_id, product_name, category_code, category_name, list_price)
SELECT DISTINCT ON (s.org_id, s.product_name)
  s.org_id, s.product_name, s.category_code,
  (SELECT n.category_name
     FROM staging.sales_1nf n
    WHERE n.org_id = s.org_id AND n.category_code = s.category_code
    GROUP BY n.category_name
    ORDER BY count(*) DESC, n.category_name
    LIMIT 1),
  s.unit_price
FROM staging.sales_1nf s
ORDER BY s.org_id, s.product_name, s.order_date DESC, s.order_no DESC;

INSERT INTO staging.order_lines_2nf (org_id, order_no, product_name, quantity, unit_price)
SELECT org_id, order_no, product_name, quantity, unit_price
FROM staging.sales_1nf;
