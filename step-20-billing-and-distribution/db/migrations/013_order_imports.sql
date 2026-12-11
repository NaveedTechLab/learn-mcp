-- 013: background order imports through Cloudflare Queues (step 12).
--
-- bulk_import_orders records ONE row in `imports`, splits the CSV into
-- batches of 50 rows and puts each batch on the learn-mcp-step-12-order-imports
-- queue. The Worker's queue consumer writes each row as an order and records
-- what happened to it in `import_rows`. get_import_status reads both tables.
--
-- Delivery is AT LEAST ONCE: the same batch can arrive twice. Two keys make a
-- repeat harmless (book lesson 19.6, apply each change once):
--   import_rows  PRIMARY KEY (org_id, import_id, row_no): one outcome per row;
--   orders       UNIQUE (org_id, import_id, import_row): one order per row.
-- The consumer skips a row that already has an outcome, and the unique key
-- stops a second order even if two copies of a batch run at the same time.
--
-- Runs on EVERY tenant database (shared and dedicated), like every migration.

CREATE TABLE imports (
  org_id          text        NOT NULL,
  import_id       uuid        NOT NULL,
  -- The user who started it (from the verified token). The consumer re-checks
  -- this person's membership and role before every batch.
  created_by      text        NOT NULL,
  -- queued: batches are on the queue (some may be done already);
  -- done: every row has an outcome; refused: the starter lost the right
  -- to import, so the remaining batches were not written.
  status          text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'done', 'refused')),
  total_rows      int         NOT NULL CHECK (total_rows BETWEEN 1 AND 500),
  total_batches   int         NOT NULL CHECK (total_batches BETWEEN 1 AND 10),
  refused_reason  text        CHECK (char_length(refused_reason) <= 300),
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE import_rows (
  org_id     text        NOT NULL,
  import_id  uuid        NOT NULL,
  -- The CSV line number (the header is line 1), so the user can find it.
  row_no     int         NOT NULL CHECK (row_no >= 2),
  status     text        NOT NULL CHECK (status IN ('done', 'failed')),
  order_no   text,
  reason     text        CHECK (char_length(reason) <= 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id),
  -- A done row names its order; a failed row says why.
  CHECK ((status = 'done' AND order_no IS NOT NULL) OR (status = 'failed' AND reason IS NOT NULL))
);

-- Orders remember the import row they came from. NULL for every other order,
-- and NULLs never clash in a UNIQUE constraint.
ALTER TABLE orders ADD COLUMN import_id uuid;
ALTER TABLE orders ADD COLUMN import_row int;
ALTER TABLE orders ADD CONSTRAINT orders_import_both CHECK ((import_id IS NULL) = (import_row IS NULL));
ALTER TABLE orders ADD CONSTRAINT orders_org_import_row_unique UNIQUE (org_id, import_id, import_row);

-- The same lock as every other business table (migrations 007 and 008).
ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON import_rows
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: the connector records imports and changes their status;
-- row outcomes are only ever added. No DELETE, no TRUNCATE for anyone.
GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT ON import_rows TO stockroom_app;
REVOKE TRUNCATE ON imports, import_rows FROM PUBLIC, CURRENT_USER;
