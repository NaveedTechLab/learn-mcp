-- 009: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- Runs on EVERY tenant database (npm run neon:migrate), like 008, so the
-- shared database and each dedicated one have the same tables.
--
-- An embedding is a list of 1,024 numbers that bge-m3 (Workers AI) makes from
-- a piece of text; texts with similar meaning get similar numbers. pgvector
-- stores it in a vector(1024) column and finds the nearest ones with the
-- cosine distance operator <=> (0 = same direction, 2 = opposite).
--
-- The vectors live in the SAME database, the SAME kind of tables and under the
-- SAME forced row-level security as every other business row: search by
-- meaning adds no new place where one company could see another's documents.

CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document of a company (discounts.md, returns.md, ...).
CREATE TABLE policy_documents (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  -- A file-like name, so a citation reads "returns.md line 4".
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}\.md$'),
  title       text        NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  -- How many lines the source document had, so a citation can be checked.
  line_count  integer     NOT NULL CHECK (line_count >= 1),
  -- Who stored this version: the owner's embed script ('embed-script') or an admin's user id.
  updated_by  text        NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One row per PASSAGE: one numbered rule of a document, with the line it is
-- on, so every answer can cite exactly where it came from.
CREATE TABLE policy_passages (
  org_id          text         NOT NULL,
  document_id     text         NOT NULL,
  line            integer      NOT NULL CHECK (line >= 1),
  content         text         NOT NULL CHECK (length(content) BETWEEN 1 AND 1000),
  -- The vector's length must match the model: bge-m3 returns 1,024 numbers.
  -- A vector of any other length is refused on insert (practice question 8).
  embedding       vector(1024) NOT NULL,
  -- Which model made the vector. A question is only compared with passages
  -- embedded by the SAME model: vectors from two models are not comparable.
  embedding_model text         NOT NULL CHECK (length(embedding_model) BETWEEN 1 AND 100),
  -- The company is in every key: two companies may both have "discounts.md line 3".
  PRIMARY KEY (org_id, document_id, line),
  -- Replacing a document deletes its passages with it.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Product descriptions, so products can be found by meaning
-- ("something to protect my shins"), and a SKU code, to try search by
-- WORDS beside search by meaning (codes are what embeddings miss).
ALTER TABLE products ADD COLUMN sku text CHECK (sku ~ '^[A-Z]{3}-[0-9]{4}$');
ALTER TABLE products ADD COLUMN description text CHECK (length(description) BETWEEN 1 AND 500);
ALTER TABLE products ADD COLUMN description_embedding vector(1024);
ALTER TABLE products ADD COLUMN description_model text;
ALTER TABLE products ADD CONSTRAINT products_embedding_has_model
  CHECK ((description_embedding IS NULL) = (description_model IS NULL));
-- The company is in every key: a SKU is unique within one company only.
ALTER TABLE products ADD CONSTRAINT products_org_sku_unique UNIQUE (org_id, sku);

-- The same lock as every other business table (migration 007): ENABLE turns
-- the policies on, FORCE applies them to the owner too, USING decides which
-- rows a query sees, WITH CHECK which rows it may write.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege for the connector (stockroom_app):
--   search_sales_policy / find_products read;
--   add_policy_document (admins only, checked in the tool) replaces one
--   document's passages in one transaction, so it needs INSERT, UPDATE and
--   DELETE on these two tables, and nothing more. It still cannot change
--   products: only the owner's embed script writes descriptions and their
--   embeddings.
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, CURRENT_USER;

-- Descriptions and SKUs for the demo catalog, written AS the demo company
-- (row-level security is forced, even for the owner). set_config(..., true)
-- lasts until this migration's transaction ends.
SELECT set_config('app.tenant_id', 'demo-stockroom', true);
UPDATE products p SET sku = d.sku, description = d.description
FROM (VALUES
  ('Cricket Bat (English Willow)', 'CRK-1001', 'A full-size cricket bat made of English willow, for hard-ball matches and serious batting practice.'),
  ('Batting Gloves',               'CRK-1002', 'Padded gloves that protect a batter''s hands and fingers from a fast cricket ball.'),
  ('Cricket Ball (Leather)',       'CRK-1003', 'A red leather match ball with a stitched seam, for hard-ball cricket.'),
  ('Wicket Keeping Pads',          'CRK-1004', 'Light leg guards for the wicket keeper, protecting the knees and shins while crouching.'),
  ('Football (Size 5)',            'FTB-2001', 'A size 5 match football for adults and teenagers, hand-stitched in Sialkot.'),
  ('Goalkeeper Gloves',            'FTB-2002', 'Gloves with a latex palm that help a goalkeeper grip and catch the ball.'),
  ('Shin Guards',                  'FTB-2003', 'Hard shell pads worn under the socks to protect a footballer''s lower legs from kicks.'),
  ('Hockey Stick (Wood)',          'HKY-3001', 'A traditional wooden field hockey stick, good for beginners and school teams.'),
  ('Hockey Ball',                  'HKY-3002', 'A hard plastic ball for field hockey on grass or turf.'),
  ('Yoga Mat',                     'FIT-4001', 'A non-slip foam mat for yoga, stretching and floor exercises at home or in a gym.'),
  ('Dumbbell Set 10kg',            'FIT-4002', 'A pair of adjustable hand weights totalling 10 kg, for strength training at home.'),
  ('Skipping Rope',                'FIT-4003', 'A light jump rope for cardio workouts, warm-ups and boxing training.'),
  ('Team Jersey',                  'APP-5001', 'A breathable polyester shirt for team kits, which can be printed with names and numbers.'),
  ('Track Suit',                   'APP-5002', 'A warm two-piece jacket and trousers for training, travel and cold mornings.'),
  ('Hockey Stick (Composite)',     'HKY-3003', 'A light, stiff carbon composite hockey stick for advanced players who hit hard.')
) AS d (name, sku, description)
WHERE p.org_id = 'demo-stockroom' AND p.name = d.name;

-- copy_demo_company (migration 007) learns the new columns, so a company
-- seeded from now on gets the descriptions and SKUs too. The rest of the
-- function is unchanged. Embeddings are NOT copied: the embed script makes
-- them per company, with the model it records.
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

  PERFORM set_config('app.tenant_id', target_org, true);
  IF EXISTS (SELECT 1 FROM customers WHERE org_id = target_org)
     OR EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = target_org) THEN
    PERFORM set_config('app.tenant_id', coalesce(previous, ''), true);
    RETURN 0;
  END IF;

  PERFORM set_config('app.tenant_id', demo, true);
  DROP TABLE IF EXISTS pg_temp.demo_flat, pg_temp.demo_categories, pg_temp.demo_products,
                       pg_temp.demo_customers, pg_temp.demo_orders, pg_temp.demo_items;
  CREATE TEMP TABLE demo_flat       ON COMMIT DROP AS SELECT * FROM staging.flat_sales WHERE org_id = demo;
  CREATE TEMP TABLE demo_categories ON COMMIT DROP AS SELECT * FROM categories WHERE org_id = demo;
  CREATE TEMP TABLE demo_products   ON COMMIT DROP AS SELECT * FROM products WHERE org_id = demo;
  CREATE TEMP TABLE demo_customers  ON COMMIT DROP AS SELECT * FROM customers WHERE org_id = demo;
  CREATE TEMP TABLE demo_orders     ON COMMIT DROP AS SELECT * FROM orders WHERE org_id = demo;
  CREATE TEMP TABLE demo_items      ON COMMIT DROP AS SELECT * FROM order_items WHERE org_id = demo;

  PERFORM set_config('app.tenant_id', target_org, true);
  INSERT INTO staging.flat_sales
    (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
     product, category_code, category_name, unit_price, quantity)
  SELECT target_org, row_no, order_no, order_date, customer_name, customer_email, customer_city,
         product, category_code, category_name, unit_price, quantity
  FROM demo_flat;

  INSERT INTO categories (org_id, category_id, code, name)
  SELECT target_org, category_id, code, name FROM demo_categories;
  INSERT INTO products (org_id, product_id, name, category_id, list_price, sku, description)
  SELECT target_org, product_id, name, category_id, list_price, sku, description FROM demo_products;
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
REVOKE ALL ON FUNCTION copy_demo_company(text) FROM PUBLIC;

-- For companies seeded BEFORE this migration (their products have no
-- description yet): copies the demo descriptions and SKUs onto products of
-- the same name. Same pattern as copy_demo_company: read AS the demo company,
-- write AS the target company. Fills only empty descriptions, never
-- overwrites one a company wrote itself. Owner only (the embed script).
CREATE OR REPLACE FUNCTION copy_demo_descriptions(target_org text) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  demo     constant text := 'demo-stockroom';
  previous text := current_setting('app.tenant_id', true);
  updated  integer;
BEGIN
  IF target_org IS NULL OR length(target_org) = 0 OR target_org = demo THEN
    RAISE EXCEPTION 'copy_demo_descriptions needs a real company id, not %', coalesce(target_org, 'NULL');
  END IF;
  PERFORM set_config('app.tenant_id', demo, true);
  DROP TABLE IF EXISTS pg_temp.demo_descriptions;
  CREATE TEMP TABLE demo_descriptions ON COMMIT DROP AS
    SELECT name, sku, description FROM products WHERE org_id = demo AND description IS NOT NULL;

  PERFORM set_config('app.tenant_id', target_org, true);
  UPDATE products p SET sku = coalesce(p.sku, d.sku), description = d.description
  FROM demo_descriptions d
  WHERE p.org_id = target_org AND p.name = d.name AND p.description IS NULL;
  GET DIAGNOSTICS updated = ROW_COUNT;
  PERFORM set_config('app.tenant_id', coalesce(previous, ''), true);
  RETURN updated;
END;
$$;
REVOKE ALL ON FUNCTION copy_demo_descriptions(text) FROM PUBLIC;
