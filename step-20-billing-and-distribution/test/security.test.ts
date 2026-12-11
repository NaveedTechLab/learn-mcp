import { describe, expect, it } from "vitest";
import { asConnectorWithoutTenant, sql } from "./helpers";

// The database-level guarantees of this step, read from Postgres's own
// catalog, so a later migration that weakens one fails here.

// Every table that holds a company's rows: any table with an org_id column.
const BUSINESS_TABLES_SQL = `SELECT c.oid::regclass::text AS tbl, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r' AND n.nspname IN ('public', 'staging')
  AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped)
ORDER BY 1`;

describe("the connector role", () => {
  it("has no BYPASSRLS and no superuser rights", async () => {
    const role = await sql(async (c) => (await c.query("SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'stockroom_app'")).rows[0]);
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false });
  });

  it("can read and add business rows, but not update, delete, truncate or change the schema", async () => {
    const rights = await sql(async (c) => {
      const tables = (await c.query<{ tbl: string }>(BUSINESS_TABLES_SQL)).rows.map((r) => r.tbl);
      const out: Record<string, string[]> = {};
      for (const t of [...tables, "schema_migrations"]) {
        const { rows } = await c.query<{ p: string }>(
          `SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p
           WHERE has_table_privilege('stockroom_app', $1::regclass, p)`,
          [t],
        );
        out[t] = rows.map((r) => r.p);
      }
      return out;
    });
    expect(rights).toEqual({
      // Step 16: the audit log is append-only for the Worker.
      audit_log: ["SELECT", "INSERT"],
      // Step 20: billing. billing_refs has NO privilege at all: the connector
      // reaches it only through the two definer functions (migration 018).
      billing_refs: [],
      categories: ["SELECT"],
      // Step 20: Checkout sessions are recorded, then marked completed by the webhook.
      checkout_sessions: ["SELECT", "INSERT", "UPDATE"],
      // Step 20: the webhook sets the company's plan.
      company_plans: ["SELECT", "INSERT", "UPDATE"],
      // update_company_playbook replaces the playbook (admins only, checked in the tool); no DELETE.
      company_playbook: ["SELECT", "INSERT", "UPDATE"],
      company_settings: ["SELECT", "INSERT", "UPDATE"],
      customers: ["SELECT"],
      // Step 15: events are only added; publishing changes ONE column, published_at
      // (a column grant, so it is not a table-wide UPDATE; checked below).
      event_outbox: ["SELECT", "INSERT"],
      // Step 12: the consumer records imports and changes their status; row outcomes are only added.
      import_rows: ["SELECT", "INSERT"],
      imports: ["SELECT", "INSERT", "UPDATE"],
      order_items: ["SELECT", "INSERT"],
      orders: ["SELECT", "INSERT"],
      // add_policy_document replaces one document's passages (admins only, checked in the tool).
      policy_documents: ["SELECT", "INSERT", "UPDATE", "DELETE"],
      policy_passages: ["SELECT", "INSERT", "UPDATE", "DELETE"],
      products: ["SELECT"],
      // Step 13: the report Workflow records runs and moves them through their statuses.
      sales_reports: ["SELECT", "INSERT", "UPDATE"],
      schema_migrations: [],
      "staging.flat_sales": ["SELECT"],
      "staging.order_lines_2nf": [],
      "staging.orders_2nf": [],
      "staging.products_2nf": [],
      "staging.sales_1nf": [],
      // Step 20: each Stripe event is recorded once, never changed.
      stripe_events: ["SELECT", "INSERT"],
      tenants: ["SELECT"],
    });
    // Step 15: the only column the connector may change in event_outbox.
    const outboxUpdates = await sql(async (c) =>
      (await c.query<{ col: string }>(`SELECT attname AS col FROM pg_attribute WHERE attrelid = 'event_outbox'::regclass AND attnum > 0 AND NOT attisdropped
        AND has_column_privilege('stockroom_app', 'event_outbox'::regclass, attname, 'UPDATE') ORDER BY attname`)).rows.map((r) => r.col),
    );
    expect(outboxUpdates).toEqual(["published_at"]);
    const canCreate = await sql(async (c) => (await c.query("SELECT has_schema_privilege('stockroom_app', 'public', 'CREATE') AS pub, has_schema_privilege('stockroom_app', 'staging', 'CREATE') AS stg")).rows[0]);
    expect(canCreate).toEqual({ pub: false, stg: false });
  });

  it("cannot reach copy_demo_company, a SECURITY DEFINER function, a non-invoker view or a materialized view", async () => {
    const found = await sql(async (c) => {
      const definers = await c.query(`SELECT p.oid::regprocedure::text AS fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('public', 'staging') AND p.prosecdef AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE') ORDER BY 1`);
      const views = await c.query(`SELECT c.oid::regclass::text AS v FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'v'
          AND NOT coalesce('security_invoker=true' = ANY (c.reloptions), false)
          AND has_table_privilege('stockroom_app', c.oid, 'SELECT')`);
      const matviews = await c.query(`SELECT c.oid::regclass::text AS v FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'm'`);
      const seed = await c.query("SELECT has_function_privilege('stockroom_app', 'copy_demo_company(text)', 'EXECUTE') AS can");
      const describe = await c.query("SELECT has_function_privilege('stockroom_app', 'copy_demo_descriptions(text)', 'EXECUTE') AS can");
      return { definers: definers.rows, views: views.rows, matviews: matviews.rows, seed: seed.rows[0].can, describe: describe.rows[0].can };
    });
    // Step 20: the ONLY definer functions the connector may call are the
    // webhook's narrow billing lookup and the ref registration (migration 018):
    // one returns the company of ONE Stripe id, the other registers a ref for
    // the company already set in the transaction.
    expect(found).toEqual({
      definers: [{ fn: "billing_company_for_ref(text)" }, { fn: "billing_register_ref(text)" }],
      views: [],
      matviews: [],
      seed: false,
      describe: false,
    });
  });
});

describe("row-level security", () => {
  it("is enabled AND forced on every table that has an org_id, with USING and WITH CHECK on the company", async () => {
    const report = await sql(async (c) => {
      const tables = (await c.query<{ tbl: string; enabled: boolean; forced: boolean }>(BUSINESS_TABLES_SQL)).rows;
      const policies = (await c.query<{ tbl: string; roles: string[]; cmd: string; qual: string | null; check: string | null }>(
        `SELECT (schemaname || '.' || tablename)::regclass::text AS tbl, roles::text[] AS roles, cmd, qual, with_check AS check FROM pg_policies`,
      )).rows;
      return tables.map((t) => ({ ...t, policies: policies.filter((p) => p.tbl === t.tbl) }));
    });
    // Step 20: billing_refs is the one deliberate exception: it has an org_id
    // but no row-level security, because the connector has NO privilege on it
    // at all (checked above); only the two definer functions read or write it.
    const locked = report.filter((t) => t.tbl !== "billing_refs");
    expect(locked).toHaveLength(23); // 14 up to step 09, company_playbook (step 10), imports and import_rows (step 12), sales_reports (step 13), event_outbox (step 15), audit_log (step 16), company_plans, checkout_sessions and stripe_events (step 20)
    const company = "(org_id = current_setting('app.tenant_id'::text, true))";
    for (const t of locked) {
      expect(t.enabled && t.forced, `${t.tbl}: ENABLE and FORCE`).toBe(true);
      expect(t.policies, t.tbl).toHaveLength(1);
      expect(t.policies[0], t.tbl).toMatchObject({ roles: ["public"], cmd: "ALL", qual: company, check: company });
    }
  });

  it("fails closed: with no company set, the connector sees no rows at all", async () => {
    const counts = await asConnectorWithoutTenant(async (c) => {
      const out: Record<string, number> = {};
      for (const t of ["categories", "products", "customers", "orders", "order_items", "staging.flat_sales"]) {
        out[t] = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n;
      }
      return out;
    });
    // The demo company's rows are there (migration 004), but invisible.
    expect(counts).toEqual({ categories: 0, products: 0, customers: 0, orders: 0, order_items: 0, "staging.flat_sales": 0 });
  });

  it("set_config(..., true) ends with the transaction, so a reused connection carries no company", async () => {
    const after = await asConnectorWithoutTenant(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', 'demo-stockroom', true)");
      const inside = (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders")).rows[0].n;
      await c.query("COMMIT");
      const outside = (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders")).rows[0].n;
      const setting = (await c.query<{ s: string | null }>("SELECT current_setting('app.tenant_id', true) AS s")).rows[0].s;
      return { inside, outside, setting };
    });
    expect(after.inside).toBeGreaterThan(0);
    expect(after.outside).toBe(0);
    expect(after.setting ?? "").toBe("");
  });

  it("neither role may TRUNCATE (row-level security does not apply to it)", async () => {
    const grants = await sql(async (c) => (await c.query(`SELECT c.oid::regclass::text AS tbl, grantee::regrole::text AS who
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
      WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'r' AND a.privilege_type = 'TRUNCATE'`)).rows);
    expect(grants).toEqual([]);
  });
});
