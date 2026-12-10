-- 016: business events (step 15), written by the TRANSACTIONAL OUTBOX.
--
-- When an order is saved, the event that says so is written to event_outbox
-- in the SAME transaction (src/events.ts, called from createOrder). So:
--   - a rolled-back order leaves no event behind (both roll back together);
--   - a committed order always has its event, even if publishing it to the
--     events queue fails afterwards: the row stays unpublished and the next
--     publish (or the sweeper) sends it later;
--   - events/poll and list_recent_events read this table directly, so they
--     never depend on the queue at all.
--
-- Two event types:
--   order.created            one per new order (dedupe_key order:<order_no>)
--   sales.threshold_reached  once per company, month and target
--                            (dedupe_key threshold:<YYYY-MM>:<target>), when
--                            the month's sales first reach the company's
--                            monthly_sales_target.
--
-- Payloads are small on purpose (book lesson 17.7): ids, totals and a
-- customer NAME, never emails, addresses or order lines.
--
-- Like every migration, this runs on EVERY tenant database (shared and
-- dedicated).

-- The monthly target behind sales.threshold_reached, per company (a setting,
-- like sales_threshold, which still means "a large order").
ALTER TABLE company_settings
  ADD COLUMN monthly_sales_target numeric(14,2) NOT NULL DEFAULT 500000 CHECK (monthly_sales_target > 0);

CREATE TABLE event_outbox (
  org_id       text        NOT NULL,
  -- The poll cursor. Within one company, events are numbered in COMMIT
  -- order, because every transaction that writes one first takes the
  -- company's order-number lock (createOrder) and holds it to commit.
  seq          bigint      GENERATED ALWAYS AS IDENTITY,
  -- The id every delivery carries, so a client that gets it twice can drop the copy.
  event_id     uuid        NOT NULL,
  name         text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  data         jsonb       NOT NULL CHECK (octet_length(data::text) <= 2000),
  -- What makes an event happen only once (unique per company).
  dedupe_key   text        NOT NULL CHECK (char_length(dedupe_key) <= 100),
  -- The tenant envelope of the request that caused the event (step 7).
  created_by   text        NOT NULL,
  request_id   text        NOT NULL,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  -- Set when the event was handed to the events queue; NULL = still to send.
  published_at timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id),
  UNIQUE (org_id, dedupe_key)
);

-- The publisher looks for a company's unpublished events, oldest first.
CREATE INDEX event_outbox_unpublished ON event_outbox (org_id, seq) WHERE published_at IS NULL;

-- The same lock as every other business table (migration 007).
ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_outbox
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: the connector reads and writes events and marks them
-- published. No DELETE (old events are pruned by the owner, not the Worker).
GRANT SELECT, INSERT ON event_outbox TO stockroom_app;
GRANT UPDATE (published_at) ON event_outbox TO stockroom_app;
DO $$
BEGIN
  EXECUTE format('GRANT USAGE ON SEQUENCE %s TO stockroom_app', pg_get_serial_sequence('public.event_outbox', 'seq'));
END;
$$;
REVOKE TRUNCATE ON event_outbox FROM PUBLIC, CURRENT_USER;
