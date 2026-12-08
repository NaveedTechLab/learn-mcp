-- 011: each company's sales playbook (step 10).
--
-- The server builds a per-company "company-playbook" skill from this row
-- (src/skills.ts). An admin writes it through the admin-only
-- update_company_playbook tool. The text is stored as plain DATA: the skill
-- shows it as quoted data under a fixed heading, never as instructions.
--
-- Runs on EVERY tenant database (shared and dedicated), like every migration.
CREATE TABLE company_playbook (
  org_id          text        PRIMARY KEY,
  -- Tight limits here too, so a bug in the tool's Zod schema can't store more.
  sales_targets   text        NOT NULL CHECK (char_length(sales_targets) BETWEEN 1 AND 600),
  product_terms   text        NOT NULL CHECK (char_length(product_terms) BETWEEN 1 AND 600),
  -- One step per array item, in order.
  sign_off_steps  text[]      NOT NULL CHECK (cardinality(sign_off_steps) BETWEEN 1 AND 8),
  updated_by      text        NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- The same lock as every other business table (migrations 007 and 008).
ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbook
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: the connector reads, creates and changes its own company's
-- playbook. No DELETE (an admin replaces it), no TRUNCATE for anyone.
GRANT SELECT, INSERT, UPDATE ON company_playbook TO stockroom_app;
REVOKE TRUNCATE ON company_playbook FROM PUBLIC, CURRENT_USER;
