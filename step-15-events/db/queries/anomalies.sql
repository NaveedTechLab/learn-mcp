-- The three anomalies of the flat spreadsheet, shown with queries.
-- Read-only: run them on the step-14-dev branch (Neon console > SQL Editor).
-- Predict each result before you run it.

-- 1. UPDATE anomaly: one customer, two cities.
--    Karachi Sports Mart moved, and only some rows were updated.
SELECT customer_email, customer_city, count(*) AS rows
FROM staging.flat_sales
WHERE org_id = 'demo-stockroom' AND customer_email = 'orders@karachisportsmart.example'
GROUP BY customer_email, customer_city;

-- The same problem with names and categories:
SELECT customer_email, string_agg(DISTINCT customer_name, ' | ') AS names
FROM staging.flat_sales WHERE org_id = 'demo-stockroom'
GROUP BY customer_email HAVING count(DISTINCT customer_name) > 1;

SELECT category_code, string_agg(DISTINCT category_name, ' | ') AS names
FROM staging.flat_sales WHERE org_id = 'demo-stockroom' AND category_code NOT LIKE '%;%'
GROUP BY category_code HAVING count(DISTINCT category_name) > 1;

-- 2. INSERT anomaly: a new product (or a new customer) cannot be added
--    without inventing an order, because every row IS an order line.
--    order_no, order_date and the customer columns are NOT NULL:
--    this fails, which is the point.
-- INSERT INTO staging.flat_sales (org_id, row_no, product, category_code, category_name, unit_price, quantity)
-- VALUES ('demo-stockroom', 9999, 'Hockey Stick (Composite)', 'HKY', 'Hockey', '7200', '0');

-- 3. DELETE anomaly: Gilgit Mountain Gear and the Snooker Cue each appear on
--    one row only. Deleting that order (say it was cancelled) would also
--    delete the only record that the customer and the product exist.
SELECT row_no, order_no, customer_name, product
FROM staging.flat_sales
WHERE org_id = 'demo-stockroom'
  AND (customer_email = 'orders@gilgitmountain.example' OR product = 'Snooker Cue');
-- (Don't run the DELETE; count what it WOULD remove instead:)
SELECT count(*) AS customers_left_after_delete
FROM (SELECT DISTINCT customer_email FROM staging.flat_sales
      WHERE org_id = 'demo-stockroom' AND order_no <> 'SO-0125') AS c
WHERE customer_email = 'orders@gilgitmountain.example';

-- And the 1NF problem: cells with several values can't be summed.
SELECT row_no, product, unit_price, quantity
FROM staging.flat_sales
WHERE org_id = 'demo-stockroom' AND product LIKE '%;%';
