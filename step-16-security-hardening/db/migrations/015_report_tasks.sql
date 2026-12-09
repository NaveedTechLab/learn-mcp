-- 015: sales reports as MCP tasks (step 14).
--
-- Step 14 puts the MCP Tasks extension in front of the step 13 report
-- Workflow: generate_sales_report answers with a task handle (the run_id,
-- which is also the Workflow instance id), and tasks/get reads THIS row to
-- say how the task is going. So the row now also holds:
--   - the period the report covers (any 1 to 36 whole months, not only a
--     calendar year); a run recorded without one (start_sales_report) is the
--     calendar year in `year`, as in step 13;
--   - how many orders the period has, so progress can say "page 2 of 3";
--   - two new statuses: awaiting_confirmation (a report of more than 12
--     months waits for the user to confirm its size: the task's
--     input_required) and cancelled (by the user, or because the person who
--     started it lost access while it waited);
--   - updated_at, the task's lastUpdatedAt, kept by a trigger so no UPDATE
--     can forget it.
--
-- Like every migration, this runs on EVERY tenant database (shared and
-- dedicated), and every write the Workflow makes stays idempotent.

ALTER TABLE sales_reports
  -- The first day of the first month, and how many months. NULL = the
  -- calendar year in `year` (12 months from January).
  ADD COLUMN period_start      date CHECK (period_start IS NULL OR extract(day FROM period_start) = 1),
  ADD COLUMN months            int  CHECK (months IS NULL OR months BETWEEN 1 AND 36),
  -- Counted by the run's first step; NULL until then.
  ADD COLUMN orders_in_period  int  CHECK (orders_in_period IS NULL OR orders_in_period >= 0),
  -- Who confirmed a long report (the starter themselves, re-checked).
  ADD COLUMN confirmed_by      text,
  ADD COLUMN cancelled_reason  text CHECK (char_length(cancelled_reason) <= 300),
  ADD COLUMN updated_at        timestamptz NOT NULL DEFAULT now();

-- Both period columns or neither.
ALTER TABLE sales_reports
  ADD CONSTRAINT sales_reports_period_pair CHECK ((period_start IS NULL) = (months IS NULL));

-- The two new statuses. (The old check was created unnamed in migration 014;
-- Postgres named it sales_reports_status_check.)
ALTER TABLE sales_reports DROP CONSTRAINT sales_reports_status_check;
ALTER TABLE sales_reports
  ADD CONSTRAINT sales_reports_status_check CHECK (
    status IN ('running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'expired', 'cancelled', 'failed')
  );
-- A cancelled run says why.
ALTER TABLE sales_reports
  ADD CONSTRAINT sales_reports_cancelled_reason CHECK (status <> 'cancelled' OR cancelled_reason IS NOT NULL);

-- updated_at moves on every change, whoever makes it (a tool or a Workflow step).
CREATE FUNCTION sales_reports_touch() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER sales_reports_touch BEFORE UPDATE ON sales_reports
  FOR EACH ROW EXECUTE FUNCTION sales_reports_touch();

-- No new grants: stockroom_app already has SELECT, INSERT, UPDATE on the
-- table (migration 014), still no DELETE, and row-level security is unchanged.
