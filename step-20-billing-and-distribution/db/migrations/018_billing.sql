-- 018: plans, payment and usage limits (step 20).
--
-- Billing is CONTROL-PLANE data, like the tenants table (migration 008): the
-- Worker reads and writes it in the SHARED database for every company, also
-- for a company whose sales data lives in a dedicated database. So a Stripe
-- webhook, which has no signed-in user, needs to look in one place only.
-- Like every migration this file runs on every tenant database; the copies
-- in a dedicated database stay empty.
--
--   plans              the three plans and their monthly limits (a catalog, no company data)
--   company_plans      each company's plan, kept in sync by Stripe's webhooks
--   checkout_sessions  each Checkout session the server created, recorded against its company
--   stripe_events      each Stripe event already handled (so a repeat does nothing)
--   billing_refs       Stripe id -> company, readable ONLY through billing_company_for_ref()
--
-- Usage itself is NOT counted here: it is counted per company in a Durable
-- Object (src/usage-meter.ts), which counts concurrent calls one at a time.

-- The plans. Limits are in usage UNITS a month: one tool call is one unit;
-- a sales report is 15 units per month it covers (src/billing.ts, costOf).
CREATE TABLE plans (
  id              text PRIMARY KEY CHECK (id IN ('free', 'pro', 'team')),
  name            text    NOT NULL,
  rank            integer NOT NULL UNIQUE,
  price_usd_cents integer NOT NULL CHECK (price_usd_cents >= 0),
  monthly_units   integer NOT NULL CHECK (monthly_units > 0),
  -- The Stripe price for a paid plan (scripts/stripe-setup.ts fills it in). Not secret.
  stripe_price_id text CHECK (stripe_price_id IS NULL OR stripe_price_id ~ '^price_[A-Za-z0-9]+$')
);

INSERT INTO plans (id, name, rank, price_usd_cents, monthly_units) VALUES
  ('free', 'Free', 0, 0, 100),
  ('pro', 'Pro', 1, 2900, 1500),
  ('team', 'Team', 2, 9900, 10000);

-- A catalog the same for everyone: the connector may read it, never change it.
GRANT SELECT ON plans TO stockroom_app;

-- Each company's plan. No row = the Free plan.
CREATE TABLE company_plans (
  org_id                 text PRIMARY KEY,
  plan_id                text NOT NULL REFERENCES plans (id),
  status                 text NOT NULL CHECK (status IN ('active', 'past_due', 'canceled')),
  stripe_customer_id     text CHECK (stripe_customer_id IS NULL OR stripe_customer_id ~ '^cus_[A-Za-z0-9]+$'),
  stripe_subscription_id text CHECK (stripe_subscription_id IS NULL OR stripe_subscription_id ~ '^sub_[A-Za-z0-9]+$'),
  -- The Stripe time (event.created) of the newest event applied. An OLDER
  -- event arriving late never undoes a newer change.
  last_event_at          timestamptz NOT NULL,
  -- When the plan last went DOWN (a cancellation or a downgrade). Background
  -- work started before it stops at its next run-time check.
  downgraded_at          timestamptz,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

-- Every Checkout session the server created: WHICH company and WHICH plan,
-- written when the session is created, by an owner or admin. The webhook
-- trusts this row, never Stripe metadata or anything the client sent.
CREATE TABLE checkout_sessions (
  org_id       text NOT NULL,
  session_id   text PRIMARY KEY CHECK (session_id ~ '^cs_(test|live)_[A-Za-z0-9]+$'),
  plan_id      text NOT NULL REFERENCES plans (id),
  created_by   text NOT NULL CHECK (char_length(created_by) <= 128),
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

-- Each Stripe event handled once. outcome = what it did.
CREATE TABLE stripe_events (
  org_id        text NOT NULL,
  event_id      text PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9]+$'),
  type          text NOT NULL CHECK (char_length(type) <= 100),
  event_created timestamptz NOT NULL,
  outcome       text NOT NULL CHECK (outcome IN ('applied', 'ignored_older', 'ignored_type')),
  received_at   timestamptz NOT NULL DEFAULT now()
);

-- The same lock as every other company table (migration 007).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_plans', 'checkout_sessions', 'stripe_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$, t);
  END LOOP;
END;
$$;

GRANT SELECT, INSERT, UPDATE ON company_plans TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON stripe_events TO stockroom_app;

-- The webhook's ONE narrow lookup. A Stripe event arrives with no signed-in
-- user, so forced row-level security hides every company's rows. This table
-- maps a Stripe id (a Checkout session or a subscription) to its company. The
-- connector has NO privilege on it at all: it can only
--   - register a ref for the company ALREADY SET in its transaction, and
--   - ask which company ONE given ref belongs to.
-- Both run as the table's owner (SECURITY DEFINER), with a fixed search_path.
CREATE TABLE billing_refs (
  ref        text PRIMARY KEY CHECK (ref ~ '^(cs_(test|live)|sub)_[A-Za-z0-9]+$'),
  org_id     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON billing_refs FROM PUBLIC;

CREATE FUNCTION billing_register_ref(p_ref text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE company text := current_setting('app.tenant_id', true);
BEGIN
  IF company IS NULL OR company = '' THEN
    RAISE EXCEPTION 'billing_register_ref needs the company set first';
  END IF;
  -- First writer wins: a ref can never be moved to another company.
  INSERT INTO billing_refs (ref, org_id) VALUES (p_ref, company) ON CONFLICT (ref) DO NOTHING;
END;
$$;

CREATE FUNCTION billing_company_for_ref(p_ref text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT org_id FROM billing_refs WHERE ref = p_ref;
$$;

REVOKE ALL ON FUNCTION billing_register_ref(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_company_for_ref(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_register_ref(text) TO stockroom_app;
GRANT EXECUTE ON FUNCTION billing_company_for_ref(text) TO stockroom_app;

-- The audit log gets one more outcome: a call refused by the plan's limit.
ALTER TABLE audit_log DROP CONSTRAINT audit_log_outcome_check;
ALTER TABLE audit_log ADD CONSTRAINT audit_log_outcome_check
  CHECK (outcome IN ('ok', 'error', 'confirmation_requested', 'confirmation_declined', 'confirmation_refused', 'limit_reached'));
