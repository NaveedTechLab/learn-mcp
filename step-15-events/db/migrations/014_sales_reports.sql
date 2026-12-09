-- 014: year-end sales reports built by a Cloudflare Workflow (step 13).
--
-- start_sales_report records ONE row here (status running) and then starts a
-- run of the SalesReportWorkflow whose instance id IS run_id. The Workflow's
-- steps update this row: pages read, the finished report, the approval and
-- the final status. get_report_status reads it (and asks the Workflow engine
-- for the run's own status); approve_report checks it before it sends the
-- approval event.
--
-- Every Workflow step may run more than once (a retry, or a replay after a
-- crash), so every write here is IDEMPOTENT (book lesson 19.6):
--   pages_read    GREATEST(pages_read, n): reading page 2 again changes nothing;
--   report        overwritten by run_id with the same deterministic JSON;
--   final status  only moves out of 'awaiting_approval' once
--                 (UPDATE ... WHERE status = 'awaiting_approval').
--
-- Runs on EVERY tenant database (shared and dedicated), like every migration.

CREATE TABLE sales_reports (
  org_id          text        NOT NULL,
  -- The Workflow instance id. Chosen by the tool, never by the model.
  run_id          uuid        NOT NULL,
  -- The member who started it (from the verified token). The Workflow re-checks
  -- this person's membership before it saves and before it publishes.
  created_by      text        NOT NULL,
  -- The calendar year the report covers (January to December, UTC).
  year            int         NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- running: the Workflow is reading and summing; awaiting_approval: the report
  -- is saved and the run waits for an admin's approval event; published: an
  -- admin approved it and both people still had the right; refused: someone
  -- lost the right (the reason says who); expired: nobody approved in time;
  -- failed: the run could not be started.
  status          text        NOT NULL DEFAULT 'running'
                  CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  -- A short, plain name of what the run is doing now, for get_report_status.
  stage           text        NOT NULL DEFAULT 'queued' CHECK (char_length(stage) <= 60),
  pages_read      int         NOT NULL DEFAULT 0 CHECK (pages_read >= 0),
  -- The finished report: totals, by month, top products and top customers.
  -- Small (a few KB): the raw orders are never stored here.
  report          jsonb,
  approved_by     text,
  refused_reason  text        CHECK (char_length(refused_reason) <= 300),
  created_at      timestamptz NOT NULL DEFAULT now(),
  saved_at        timestamptz,
  finished_at     timestamptz,
  PRIMARY KEY (org_id, run_id),
  -- A published report names who approved it; a refused one says why.
  CHECK (status <> 'published' OR (approved_by IS NOT NULL AND report IS NOT NULL)),
  CHECK (status <> 'refused' OR refused_reason IS NOT NULL)
);

-- get_report_status lists a company's latest runs.
CREATE INDEX sales_reports_org_created ON sales_reports (org_id, created_at DESC);

-- The same lock as every other business table (migrations 007 and 008).
ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: the connector records runs and moves them through their
-- statuses. No DELETE, no TRUNCATE for anyone.
GRANT SELECT, INSERT, UPDATE ON sales_reports TO stockroom_app;
REVOKE TRUNCATE ON sales_reports FROM PUBLIC, CURRENT_USER;
