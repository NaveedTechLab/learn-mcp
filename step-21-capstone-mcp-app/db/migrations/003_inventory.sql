-- 003: Stockroom Inventory's business data, in third normal form.
--
--   suppliers             who the company buys from, with their terms
--   products              what the company stocks; reorder rules; preferred supplier
--   stock_movements       every change to stock (receipt, sale, adjustment, count),
--                         append-only. Stock on hand is NOT stored anywhere: it is
--                         the sum of a product's movements (the stock_levels view),
--                         so it can never disagree with its own history (3NF: no
--                         value that depends on other rows is kept twice).
--   purchase_orders       an order to a supplier and its approval state
--   purchase_order_lines  what each purchase order asks for, at what unit cost
--
-- Every table carries org_id, and every key and foreign key starts with it,
-- so a row can only ever point at a row of the SAME company (book lesson 19.6).
-- Row-level security is FORCED on every table: even the owner sees only the
-- company set in app.tenant_id for the transaction (src/db.ts, forTenant).

CREATE TABLE suppliers (
  org_id         text     NOT NULL,
  supplier_id    integer  NOT NULL,
  name           text     NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  email          text     NOT NULL CHECK (char_length(email) <= 200),
  lead_time_days smallint NOT NULL CHECK (lead_time_days BETWEEN 0 AND 180),
  payment_terms  text     NOT NULL CHECK (char_length(payment_terms) <= 200),
  -- Free text written by the supplier or staff: DATA, never instructions (src/untrusted.ts).
  notes          text     NOT NULL DEFAULT '' CHECK (char_length(notes) <= 1000),
  PRIMARY KEY (org_id, supplier_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id        text          NOT NULL,
  product_id    integer       NOT NULL,
  sku           text          NOT NULL CHECK (sku ~ '^[A-Z0-9-]{3,32}$'),
  name          text          NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  unit          text          NOT NULL CHECK (unit IN ('each', 'box', 'carton', 'kg', 'litre', 'pack')),
  unit_cost     numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  -- When stock on hand falls to this or below, the product is "low".
  reorder_point integer       NOT NULL CHECK (reorder_point >= 0),
  -- How many to order when it is low (a suggestion; the user decides).
  reorder_qty   integer       NOT NULL CHECK (reorder_qty > 0),
  supplier_id   integer       NOT NULL,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE purchase_orders (
  org_id      text        NOT NULL,
  po_id       integer     GENERATED ALWAYS AS IDENTITY,
  po_no       text        NOT NULL CHECK (po_no ~ '^PO-[0-9]{4,6}$'),
  supplier_id integer     NOT NULL,
  status      text        NOT NULL CHECK (status IN ('pending_approval', 'approved', 'received', 'cancelled')),
  note        text        NOT NULL DEFAULT '' CHECK (char_length(note) <= 500),
  created_by  text        NOT NULL CHECK (char_length(created_by) <= 128),
  created_at  timestamptz NOT NULL DEFAULT now(),
  approved_by text        CHECK (char_length(approved_by) <= 128),
  approved_at timestamptz,
  received_by text        CHECK (char_length(received_by) <= 128),
  received_at timestamptz,
  cancelled_by text       CHECK (char_length(cancelled_by) <= 128),
  cancelled_at timestamptz,
  -- The UserState draft this order came from (Durable Object). Unique per
  -- company, so submitting the same draft twice makes ONE order.
  draft_id    uuid,
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_no),
  UNIQUE (org_id, draft_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE purchase_order_lines (
  org_id     text          NOT NULL,
  po_id      integer       NOT NULL,
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  -- The cost agreed when the order was made: it may differ from today's unit_cost.
  unit_cost  numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE TABLE stock_movements (
  org_id      text        NOT NULL,
  movement_id bigint      GENERATED ALWAYS AS IDENTITY,
  product_id  integer     NOT NULL,
  -- Positive adds stock (a receipt, a count that found more), negative removes it.
  quantity    integer     NOT NULL CHECK (quantity <> 0 AND quantity BETWEEN -100000 AND 100000),
  kind        text        NOT NULL CHECK (kind IN ('opening', 'receipt', 'sale', 'adjustment')),
  reason      text        NOT NULL DEFAULT '' CHECK (char_length(reason) <= 200),
  po_id       integer,
  created_by  text        NOT NULL CHECK (char_length(created_by) <= 128),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  -- A receipt always names its purchase order; nothing else does.
  CHECK ((kind = 'receipt') = (po_id IS NOT NULL))
);

-- A purchase order is received ONCE: one receipt movement per order line at most.
CREATE UNIQUE INDEX stock_movements_one_receipt ON stock_movements (org_id, po_id, product_id) WHERE kind = 'receipt';
CREATE INDEX stock_movements_by_product ON stock_movements (org_id, product_id, created_at DESC);
CREATE INDEX purchase_orders_by_status ON purchase_orders (org_id, status, created_at DESC);

-- Stock on hand per product, computed from the movements. security_invoker:
-- the view runs with the CALLER's rights, so row-level security on the
-- tables underneath still applies (a plain view would run as its owner).
CREATE VIEW stock_levels WITH (security_invoker = true) AS
SELECT p.org_id, p.product_id, p.sku, p.name, p.unit, p.unit_cost, p.reorder_point, p.reorder_qty, p.supplier_id,
       COALESCE(SUM(m.quantity), 0)::integer AS on_hand
FROM products p
LEFT JOIN stock_movements m ON m.org_id = p.org_id AND m.product_id = p.product_id
GROUP BY p.org_id, p.product_id;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers', 'products', 'purchase_orders', 'purchase_order_lines', 'stock_movements'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$, t);
  END LOOP;
END;
$$;

-- Least privilege: only what the tools do.
--   suppliers: read only (the catalog is loaded by the owner's seed script).
--   products: read, and change only the two reorder rules (set_reorder_rule).
--   purchase orders: create, and change only their status columns.
--   stock movements: append-only, like a ledger. No UPDATE or DELETE anywhere.
GRANT SELECT ON suppliers, products, stock_levels TO stockroom_app;
GRANT UPDATE (reorder_point, reorder_qty) ON products TO stockroom_app;
GRANT SELECT, INSERT ON purchase_orders, purchase_order_lines, stock_movements TO stockroom_app;
GRANT UPDATE (status, approved_by, approved_at, received_by, received_at, cancelled_by, cancelled_at) ON purchase_orders TO stockroom_app;
DO $$
BEGIN
  EXECUTE format('GRANT USAGE ON SEQUENCE %s TO stockroom_app', pg_get_serial_sequence('public.purchase_orders', 'po_id'));
  EXECUTE format('GRANT USAGE ON SEQUENCE %s TO stockroom_app', pg_get_serial_sequence('public.stock_movements', 'movement_id'));
END;
$$;
REVOKE TRUNCATE ON suppliers, products, purchase_orders, purchase_order_lines, stock_movements FROM PUBLIC, CURRENT_USER;
