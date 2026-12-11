-- 019: no TRUNCATE on the step 20 billing tables (the rule from migration 017).
--
-- TRUNCATE ignores row-level security, so no role may use it on a table
-- that holds company rows. Migration 018 created the billing tables without
-- this line; it is a new migration, not an edit, because 018 is already
-- applied on the Neon branches.
REVOKE TRUNCATE ON plans, company_plans, checkout_sessions, stripe_events, billing_refs FROM PUBLIC, CURRENT_USER;
