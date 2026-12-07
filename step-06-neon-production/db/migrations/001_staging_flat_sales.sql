-- 001: the flat sales spreadsheet, loaded as it arrived.
--
-- One row per order line. The customer's name, email and city and the
-- product's name, category and price are repeated on EVERY row, exactly like
-- the spreadsheet a small distributor keeps. Some cells hold more than one
-- value ("Cricket Bat; Batting Gloves"). Every column is text where the
-- spreadsheet allowed anything, because that is what the import looked like.
--
-- All of it belongs to the demo company 'demo-stockroom'. The seed script
-- (005's copy_demo_company) copies it into a real signed-in company.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  org_id         text    NOT NULL,  -- the company (tenant) this row belongs to
  row_no         integer NOT NULL,  -- the spreadsheet's row number
  order_no       text    NOT NULL,  -- "SO-0001"; one order has several rows
  order_date     date    NOT NULL,
  customer_name  text    NOT NULL,
  customer_email text    NOT NULL,
  customer_city  text    NOT NULL,
  product        text    NOT NULL,  -- sometimes "A; B": breaks 1NF
  category_code  text    NOT NULL,  -- sometimes "CRK; CRK"
  category_name  text    NOT NULL,
  unit_price     text    NOT NULL,  -- sometimes "4950; 1800"
  quantity       text    NOT NULL,  -- sometimes "2; 3"
  PRIMARY KEY (org_id, row_no)      -- the only thing that is unique: the row
);

-- A year of sales: 120 orders from 1 Dec 2025 to 30 Nov 2026, one to three
-- lines each. The numbers come from simple arithmetic on the order number, so
-- every database built from this file holds exactly the same rows.
WITH customers (c, name, email, city) AS (
  VALUES
    (1,  'Karachi Sports Mart',    'orders@karachisportsmart.example',  'Karachi'),
    (2,  'Lahore Traders',         'buying@lahoretraders.example',      'Lahore'),
    (3,  'Islamabad Fitness Hub',  'store@islamabadfitness.example',    'Islamabad'),
    (4,  'Faisalabad Kit House',   'kits@faisalabadkit.example',        'Faisalabad'),
    (5,  'Multan Play Store',      'hello@multanplay.example',          'Multan'),
    (6,  'Peshawar Athletics',     'orders@peshawarathletics.example',  'Peshawar'),
    (7,  'Rawalpindi Sports Co',   'sales@rawalpindisports.example',    'Rawalpindi'),
    (8,  'Quetta Outdoor',         'shop@quettaoutdoor.example',        'Quetta'),
    (9,  'Hyderabad Games Centre', 'games@hyderabadgames.example',      'Hyderabad'),
    (10, 'Sialkot Pro Shop',       'pro@sialkotproshop.example',        'Sialkot'),
    (11, 'Gujranwala Champions',   'team@gujranwalachampions.example',  'Gujranwala'),
    (12, 'Abbottabad Active',      'info@abbottabadactive.example',     'Abbottabad')
),
products (p, name, cat_code, cat_name, price) AS (
  VALUES
    (1,  'Cricket Bat (English Willow)', 'CRK', 'Cricket',  4500),
    (2,  'Batting Gloves',               'CRK', 'Cricket',  1800),
    (3,  'Cricket Ball (Leather)',       'CRK', 'Cricket',   950),
    (4,  'Wicket Keeping Pads',          'CRK', 'Cricket',  3200),
    (5,  'Football (Size 5)',            'FTB', 'Football', 2400),
    (6,  'Goalkeeper Gloves',            'FTB', 'Football', 2100),
    (7,  'Shin Guards',                  'FTB', 'Football',  850),
    (8,  'Hockey Stick (Wood)',          'HKY', 'Hockey',   3800),
    (9,  'Hockey Ball',                  'HKY', 'Hockey',    450),
    (10, 'Yoga Mat',                     'FIT', 'Fitness',  1500),
    (11, 'Dumbbell Set 10kg',            'FIT', 'Fitness',  5200),
    (12, 'Skipping Rope',                'FIT', 'Fitness',   350),
    (13, 'Team Jersey',                  'APP', 'Apparel',  1200),
    (14, 'Track Suit',                   'APP', 'Apparel',  3500)
),
lines AS (
  SELECT o, l
  FROM generate_series(1, 120) AS o,
       generate_series(1, 1 + (o * 7) % 3) AS l      -- 1 to 3 lines per order
),
shaped AS (
  SELECT
    o, l,
    'SO-' || lpad(o::text, 4, '0') AS order_no,
    date '2025-12-01' + ((o - 1) * 364 / 119) AS order_date,
    -- Two big buyers, then everyone else in turn.
    CASE WHEN o % 3 = 0 THEN 1 WHEN o % 5 = 0 THEN 2 ELSE 1 + (o * 7) % 12 END AS c,
    1 + (o * 3 + l * 5) % 14 AS p                     -- different product per line
  FROM lines
)
INSERT INTO staging.flat_sales
  (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
   product, category_code, category_name, unit_price, quantity)
SELECT
  'demo-stockroom',
  row_number() OVER (ORDER BY s.o, s.l),
  s.order_no,
  s.order_date,
  cu.name, cu.email, cu.city,
  pr.name, pr.cat_code, pr.cat_name,
  -- The bat's catalog price went up on 1 June 2026. Old lines keep the old price.
  (CASE WHEN pr.p = 1 AND s.order_date >= date '2026-06-01' THEN 4950 ELSE pr.price END)::text,
  ((1 + (s.o * s.l * 5) % 9) * CASE WHEN pr.price < 1000 THEN 6 ELSE 1 END)::text
FROM shaped s
JOIN customers cu ON cu.c = s.c
JOIN products pr ON pr.p = s.p;

-- The mess real spreadsheets collect over a year --------------------------

-- Update anomaly: Karachi Sports Mart moved to Hyderabad, and someone updated
-- the city on only some of its rows (the even-numbered orders).
UPDATE staging.flat_sales
SET customer_city = 'Hyderabad'
WHERE org_id = 'demo-stockroom'
  AND customer_email = 'orders@karachisportsmart.example'
  AND substr(order_no, 4)::int % 2 = 0;

-- The same customer typed two ways: same email, different name.
UPDATE staging.flat_sales
SET customer_name = 'Lahore Traders Ltd'
WHERE org_id = 'demo-stockroom'
  AND customer_email = 'buying@lahoretraders.example'
  AND substr(order_no, 4)::int % 2 = 1;

-- The same category code with two names.
UPDATE staging.flat_sales
SET category_name = 'Cricket Gear'
WHERE org_id = 'demo-stockroom'
  AND category_code = 'CRK'
  AND row_no % 5 = 0;

-- Rows typed with several products in one cell (breaks 1NF), plus the only
-- sale of a Snooker Cue and the only order from Gilgit Mountain Gear (delete
-- anomaly: delete these rows and those facts disappear with them).
INSERT INTO staging.flat_sales
  (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
   product, category_code, category_name, unit_price, quantity)
SELECT 'demo-stockroom', base.n + v.k, v.order_no, v.order_date::date, v.customer_name, v.customer_email,
       v.customer_city, v.product, v.category_code, v.category_name, v.unit_price, v.quantity
FROM (SELECT max(row_no) AS n FROM staging.flat_sales WHERE org_id = 'demo-stockroom') AS base,
(VALUES
  (1, 'SO-0121', '2026-02-14', 'Multan Play Store', 'hello@multanplay.example', 'Multan',
      'Cricket Bat (English Willow); Batting Gloves', 'CRK; CRK', 'Cricket', '4500; 1800', '2; 3'),
  (2, 'SO-0122', '2026-04-03', 'Sialkot Pro Shop', 'pro@sialkotproshop.example', 'Sialkot',
      'Football (Size 5); Shin Guards; Goalkeeper Gloves', 'FTB; FTB; FTB', 'Football', '2400; 850; 2100', '4; 12; 2'),
  (3, 'SO-0123', '2026-07-19', 'Islamabad Fitness Hub', 'store@islamabadfitness.example', 'Islamabad',
      'Yoga Mat; Skipping Rope', 'FIT; FIT', 'Fitness', '1500; 350', '10; 24'),
  (4, 'SO-0124', '2026-09-08', 'Rawalpindi Sports Co', 'sales@rawalpindisports.example', 'Rawalpindi',
      'Team Jersey; Track Suit', 'APP; APP', 'Apparel', '1200; 3500', '15; 5'),
  (5, 'SO-0125', '2026-10-21', 'Gilgit Mountain Gear', 'orders@gilgitmountain.example', 'Gilgit',
      'Snooker Cue', 'SNK', 'Snooker', '6800', '2')
) AS v (k, order_no, order_date, customer_name, customer_email, customer_city,
        product, category_code, category_name, unit_price, quantity);
