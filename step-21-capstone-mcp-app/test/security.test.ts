import { beforeAll, describe, expect, it } from "vitest";
import { asConnectorWithoutTenant, seedCompany, sql } from "./helpers";

// One seeded company, so "no rows" below means hidden, not empty.
const SEEDED = `sec-${crypto.randomUUID().slice(0, 8)}`;
beforeAll(async () => {
  expect(await seedCompany(SEEDED)).toBe(12);
});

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
      // The audit log is append-only for the Worker.
      audit_log: ["SELECT", "INSERT"],
      // billing_refs has NO privilege at all: the connector reaches it only
      // through the two definer functions (migration 005).
      billing_refs: [],
      // Checkout sessions are recorded, then marked completed by the webhook.
      checkout_sessions: ["SELECT", "INSERT", "UPDATE"],
      // The webhook sets the company's plan.
      company_plans: ["SELECT", "INSERT", "UPDATE"],
      company_settings: ["SELECT", "INSERT", "UPDATE"],
      // A purchase order is added once; its status moves through COLUMN grants only (checked below).
      purchase_order_lines: ["SELECT", "INSERT"],
      purchase_orders: ["SELECT", "INSERT"],
      // The catalog is read-only except two columns (checked below).
      products: ["SELECT"],
      schema_migrations: [],
      // Stock is a ledger: movements are only added, never changed or deleted.
      stock_movements: ["SELECT", "INSERT"],
      // Each Stripe event is recorded once, never changed.
      stripe_events: ["SELECT", "INSERT"],
      suppliers: ["SELECT"],
      tenants: ["SELECT"],
    });
    // The only columns the connector may change.
    const updatable = await sql(async (c) =>
      (await c.query<{ col: string }>(`SELECT attrelid::regclass::text || '.' || attname AS col FROM pg_attribute
        WHERE attrelid IN ('products'::regclass, 'purchase_orders'::regclass) AND attnum > 0 AND NOT attisdropped
          AND has_column_privilege('stockroom_app', attrelid, attname, 'UPDATE') ORDER BY 1`)).rows.map((r) => r.col),
    );
    expect(updatable).toEqual([
      "products.reorder_point",
      "products.reorder_qty",
      "purchase_orders.approved_at",
      "purchase_orders.approved_by",
      "purchase_orders.cancelled_at",
      "purchase_orders.cancelled_by",
      "purchase_orders.received_at",
      "purchase_orders.received_by",
      "purchase_orders.status",
    ]);
    const canCreate = await sql(async (c) => (await c.query("SELECT has_schema_privilege('stockroom_app', 'public', 'CREATE') AS pub")).rows[0]);
    expect(canCreate).toEqual({ pub: false });
  });

  it("cannot reach the seed function, a SECURITY DEFINER function, a non-invoker view or a materialized view", async () => {
    const found = await sql(async (c) => {
      const definers = await c.query(`SELECT p.oid::regprocedure::text AS fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prosecdef AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE') ORDER BY 1`);
      const views = await c.query(`SELECT c.oid::regclass::text AS v FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'v'
          AND NOT coalesce('security_invoker=true' = ANY (c.reloptions), false)
          AND has_table_privilege('stockroom_app', c.oid, 'SELECT')`);
      const matviews = await c.query(`SELECT c.oid::regclass::text AS v FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'm'`);
      const seed = await c.query("SELECT has_function_privilege('stockroom_app', 'seed_inventory_company(text,text)', 'EXECUTE') AS can");
      return { definers: definers.rows, views: views.rows, matviews: matviews.rows, seed: seed.rows[0].can };
    });
    // The ONLY definer functions the connector may call are the webhook's
    // narrow billing lookup and the ref registration (migration 005).
    expect(found).toEqual({
      definers: [{ fn: "billing_company_for_ref(text)" }, { fn: "billing_register_ref(text)" }],
      views: [],
      matviews: [],
      seed: false,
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
    expect(locked).toHaveLength(11); // tenants, company_settings, the five inventory tables, audit_log, company_plans, checkout_sessions, stripe_events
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
      for (const t of ["suppliers", "products", "purchase_orders", "purchase_order_lines", "stock_movements", "stock_levels"]) {
        out[t] = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n;
      }
      return out;
    });
    // A seeded company's rows are there (seeded below), but invisible.
    expect(counts).toEqual({ suppliers: 0, products: 0, purchase_orders: 0, purchase_order_lines: 0, stock_movements: 0, stock_levels: 0 });
  });

  it("set_config(..., true) ends with the transaction, so a reused connection carries no company", async () => {
    const after = await asConnectorWithoutTenant(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [SEEDED]);
      const inside = (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM purchase_orders")).rows[0].n;
      await c.query("COMMIT");
      const outside = (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM purchase_orders")).rows[0].n;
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
