-- 012: orders remember the draft they came from (step 11).
--
-- A draft order is built over several messages in the user's UserState
-- Durable Object (src/user-state.ts). submit_draft writes it to Neon, then
-- clears the draft. If the network fails AFTER the order is saved but BEFORE
-- the draft is cleared, the user retries: the order must not be created
-- twice. So each order made from a draft stores the draft's id, and the id
-- is unique per company. createOrder looks it up (under the order-number
-- lock) and returns the order that already exists instead of a second one.
--
-- Orders from create_order and the demo data have no draft: NULL, and NULLs
-- never clash in a UNIQUE constraint.
--
-- Runs on EVERY tenant database (shared and dedicated), like every migration.
-- Row-level security on orders is unchanged (migration 007), and the
-- connector's INSERT grant on the table covers the new column.
ALTER TABLE orders ADD COLUMN draft_id uuid;
ALTER TABLE orders ADD CONSTRAINT orders_org_draft_unique UNIQUE (org_id, draft_id);
