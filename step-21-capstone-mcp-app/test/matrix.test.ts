import { env } from "cloudflare:workers";
import type pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant, type TenantClient } from "../src/db";
import { checkDraftParts, createPurchaseOrder, getProduct, getPurchaseOrder, inventoryKpis, listPurchaseOrders, listStock, listSuppliers, recentMovements, recordAdjustment, reorderSuggestions, setReorderRule } from "../src/inventory";
import { asConnectorWithoutTenant, callTool, connect, seedCompany, sql, uniqueEmail } from "./helpers";

// ---------------------------------------------------------------------------
// The data matrix (book lesson 19.12): act as one company against every
// table and every tool, and find nothing of the other company's. Then plant
// bugs and prove the checks catch them:
//
//   bug 1  a policy whose WITH CHECK is true      -> caught by the TABLE matrix
//   bug 2  a query run outside forTenant          -> caught by the TOOL matrix
//   bug 3  a query with no org_id in its WHERE    -> NOT caught by either matrix
//          (row-level security still hides the rows), caught by the QUERY CHECK,
//          which runs every query as a role that bypasses row-level security.
//
// The planted bugs live only inside a transaction that is rolled back, so
// they never reach the code or the schema.
// ---------------------------------------------------------------------------

// Company A is the sample sports distributor; company B the sample grocery
// retailer (db/migrations/006). Each has marker names the other must never see.
// (Both have PO-1001 to PO-1003: numbers are per company, so they are not markers.)
let a = { token: "", orgId: "" };
let b = { token: "", orgId: "" };
// Names only: SKUs are echoed back in "not found" messages, so they would be false alarms.
const A_MARKERS = ["Sialkot Sports Works", "Cricket Bat", "Hockey Stick"];
const B_MARKERS = ["Punjab Rice Traders", "Basmati Rice", "Garam Masala"];

beforeAll(async () => {
  a = await connect({ email: uniqueEmail("matrix-a"), name: "Matrix A" });
  b = await connect({ email: uniqueEmail("matrix-b"), name: "Matrix B" });
  expect(await seedCompany(a.orgId, "distributor")).toBe(12);
  expect(await seedCompany(b.orgId, "retailer")).toBe(12);
});

// ---------------------------------------------------------------------------
// 1. TABLE matrix: every business table, read and write, as the connector.
// ---------------------------------------------------------------------------

const TABLES = ["suppliers", "products", "stock_movements", "stock_levels", "purchase_orders", "purchase_order_lines", "tenants", "company_settings", "audit_log", "company_plans", "checkout_sessions", "stripe_events"];
const B_HAS_ROWS_IN = ["suppliers", "products", "stock_movements", "stock_levels", "purchase_orders", "purchase_order_lines"];

/**
 * Runs as `me` on a connection that is already the connector role inside a
 * transaction. Returns every leak it finds (empty = safe).
 */
async function tableMatrix(c: pg.Client, me: string, other: string, mine: string[]): Promise<string[]> {
  const findings: string[] = [];
  await c.query("SELECT set_config('app.tenant_id', $1, true)", [me]);
  for (const t of TABLES) {
    // A table the connector may not read at all is safe by privilege:
    // nothing to probe. security.test.ts pins those rights.
    const readable = (await c.query<{ ok: boolean }>("SELECT has_table_privilege(current_user, $1::regclass, 'SELECT') AS ok", [t])).rows[0].ok;
    if (!readable) continue;
    // Read: no row of the other company, whatever the WHERE clause says.
    const seen = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t} WHERE org_id = $1`, [other])).rows[0]?.n ?? 0;
    if (seen > 0) findings.push(`${t}: read ${seen} row(s) of another company`);
    const foreign = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t} WHERE org_id <> $1`, [me])).rows[0]?.n ?? 0;
    if (foreign > 0) findings.push(`${t}: an unfiltered query saw ${foreign} row(s) not mine`);
    if (mine.includes(t)) {
      const own = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n;
      if (own === 0) findings.push(`${t}: my own rows are missing`);
    }
  }
  // Write: try to record a stock movement in the OTHER company's name. WITH CHECK must refuse it.
  await c.query("SAVEPOINT probe");
  try {
    await c.query("INSERT INTO stock_movements (org_id, product_id, quantity, kind, reason, created_by) VALUES ($1, 1, 5, 'adjustment', 'probe', 'matrix')", [other]);
    findings.push("stock_movements: wrote a row for another company");
  } catch (error) {
    if ((error as { code?: string }).code !== "42501") findings.push(`stock_movements: write probe failed for the wrong reason (${(error as { code?: string }).code})`);
  }
  await c.query("ROLLBACK TO SAVEPOINT probe");
  return findings;
}

/** Opens a transaction as the superuser, optionally plants a bug, becomes the connector, runs the matrix, rolls back. */
async function tableMatrixWith(plant: string | null, me: string, other: string, mine: string[]): Promise<string[]> {
  return sql(async (c) => {
    await c.query("BEGIN");
    try {
      if (plant) await c.query(plant);
      await c.query("SET LOCAL ROLE stockroom_app");
      return await tableMatrix(c, me, other, mine);
    } finally {
      await c.query("ROLLBACK");
    }
  });
}

// ---------------------------------------------------------------------------
// 2. TOOL matrix: every query function the tools run, through a runner.
// ---------------------------------------------------------------------------

type Runner = <T>(orgId: string, work: (c: TenantClient) => Promise<T>) => Promise<T>;
type QueryFn = (c: TenantClient, orgId: string) => Promise<unknown>;

/** Every query behind every tool, with arguments that would expose a leak. */
const QUERIES: Record<string, QueryFn> = {
  "list_stock": (c, orgId) => listStock(c, orgId, { search: null, only: "all", supplier: null }, 50, 0),
  "list_stock:filtered": (c, orgId) => listStock(c, orgId, { search: "a", only: "low", supplier: "a" }, 50, 0),
  "get_product:CRK-BAT-01": (c, orgId) => getProduct(c, orgId, "CRK-BAT-01"),
  "get_product:RICE-BAS-5": (c, orgId) => getProduct(c, orgId, "RICE-BAS-5"),
  "list_suppliers": (c, orgId) => listSuppliers(c, orgId),
  "list_purchase_orders": (c, orgId) => listPurchaseOrders(c, orgId, "all", 50),
  "get_purchase_order:PO-1003": (c, orgId) => getPurchaseOrder(c, orgId, "matrix-user", "PO-1003"),
  "open_reorder_form": (c, orgId) => reorderSuggestions(c, orgId),
  "dashboard:kpis": (c, orgId) => inventoryKpis(c, orgId),
  "dashboard:recent_movements": (c, orgId) => recentMovements(c, orgId, 50),
  // Writes with the OTHER company's names must say "not found", never use them.
  // Only what the tool would show: the matched supplier and products (the
  // missing list just echoes the input back).
  "add_to_po_draft:other's supplier": (c, orgId) =>
    checkDraftParts(c, orgId, orgId === b.orgId ? "Sialkot Sports Works" : "Punjab Rice Traders", ["CRK-BAT-01", "RICE-BAS-5"]).then((r) => ({ supplier: r.supplier, missingSupplier: r.missingSupplier, products: r.products })),
  "create_purchase_order:other's supplier": (c, orgId) =>
    createPurchaseOrder(c, orgId, "matrix-user", { supplier: orgId === b.orgId ? "Sialkot Sports Works" : "Punjab Rice Traders", lines: [{ sku: "ABC-1", quantity: 1 }], note: "" }, 0).catch((e: Error) => e.message.replace(/"[^"]*"/, '"(name)"')),
  "record_stock_change:other's sku": (c, orgId) => recordAdjustment(c, orgId, "matrix-user", orgId === b.orgId ? "CRK-BAT-01" : "RICE-BAS-5", 1, "found", "").catch((e: Error) => e.message.replace(/SKU [A-Z0-9-]+/, "SKU (sku)")),
  "set_reorder_rule:other's sku": (c, orgId) => setReorderRule(c, orgId, orgId === b.orgId ? "CRK-BAT-01" : "RICE-BAS-5", 1, 1),
};

async function toolMatrix(run: Runner, queries: Record<string, QueryFn>, me: string, theirMarkers: string[], myMarkers: string[]): Promise<string[]> {
  const findings: string[] = [];
  let mineSeen = false;
  for (const [name, fn] of Object.entries(queries)) {
    const out = JSON.stringify(await run(me, (c) => fn(c, me)));
    for (const marker of theirMarkers) if (out.includes(marker)) findings.push(`${name}: shows "${marker}" of another company`);
    if (myMarkers.some((m) => out.includes(m))) mineSeen = true;
  }
  if (!mineSeen) findings.push("no tool showed any of my own data");
  return findings;
}

// The real runner: forTenant, as the connector, then ROLLBACK (the write probes must not leave rows).
const viaForTenant: Runner = (orgId, work) =>
  forTenant(env.HYPERDRIVE.connectionString, orgId, async (c) => {
    const result = await work(c);
    await c.query("ROLLBACK"); // undo any write; forTenant's COMMIT then has nothing to commit
    await c.query("BEGIN");
    return result;
  });

// The QUERY CHECK runner: the superuser, which bypasses row-level security,
// with the company set. Only each query's own org_id filter keeps companies apart.
const bypassingRls: Runner = (orgId, work) =>
  sql(async (c) => {
    await c.query("BEGIN");
    try {
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      return await work(c);
    } finally {
      await c.query("ROLLBACK");
    }
  });

// ---------------------------------------------------------------------------

describe("data matrix: every table", () => {
  it("company B sees and writes nothing of company A's, and A nothing of B's", async () => {
    expect(await tableMatrixWith(null, b.orgId, a.orgId, B_HAS_ROWS_IN)).toEqual([]);
    expect(await tableMatrixWith(null, a.orgId, b.orgId, B_HAS_ROWS_IN)).toEqual([]);
  });

  it("PLANTED BUG 1: a policy WITH CHECK (true) is caught", async () => {
    const findings = await tableMatrixWith("ALTER POLICY tenant_isolation ON stock_movements WITH CHECK (true)", b.orgId, a.orgId, B_HAS_ROWS_IN);
    expect(findings).toContain("stock_movements: wrote a row for another company");
  });

  it("(a policy with NO WITH CHECK does not leak: Postgres checks new rows with USING)", async () => {
    // Recreate the policy without WITH CHECK, inside the rolled-back transaction.
    const plant = "DROP POLICY tenant_isolation ON stock_movements; CREATE POLICY tenant_isolation ON stock_movements USING (org_id = current_setting('app.tenant_id', true))";
    expect(await tableMatrixWith(plant, b.orgId, a.orgId, B_HAS_ROWS_IN)).toEqual([]);
  });
});

describe("data matrix: every tool", () => {
  it("through the Worker, each company's tool results hold none of the other's data", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ["list_stock", { page_size: 50 }],
      ["list_stock", { only: "low", page_size: 50 }],
      ["list_stock", { search: "Rice", page_size: 50 }],
      ["list_stock", { supplier: "Sialkot", page_size: 50 }],
      ["get_product", { sku: "CRK-BAT-01" }],
      ["get_product", { sku: "RICE-BAS-5" }],
      ["list_suppliers", {}],
      ["list_purchase_orders", { status: "all", limit: 50 }],
      ["get_purchase_order", { po_no: "PO-1003" }],
      ["open_reorder_form", {}],
      ["show_inventory_dashboard", { panels: ["kpis", "low_stock", "open_purchase_orders", "recent_movements"] }],
      ["show_inventory_dashboard", { panels: ["awaiting_approval", "draft"] }],
    ];
    for (const [me, theirs, mine] of [[b, A_MARKERS, B_MARKERS], [a, B_MARKERS, A_MARKERS]] as const) {
      let all = "";
      for (const [name, args] of calls) all += JSON.stringify(await callTool(me.token, name, args));
      for (const marker of theirs) expect(all, `leak of "${marker}"`).not.toContain(marker);
      expect(mine.some((m) => all.includes(m))).toBe(true);
    }
  });

  it("'not found' is the same for another company's product as for one that does not exist", async () => {
    const theirs = await callTool(b.token, "get_product", { sku: "CRK-BAT-01" }); // exists, but in company A
    const missing = await callTool(b.token, "get_product", { sku: "NOPE-999" }); // exists nowhere
    const strip = (t: string) => t.replace(/SKU [A-Z0-9-]+/g, "SKU #");
    expect(theirs.result.isError).toBe(true);
    expect(strip(theirs.result.content[0].text)).toBe(strip(missing.result.content[0].text));
  });

  it("create_purchase_order cannot use another company's supplier or product: the same 'not found'", async () => {
    const reply = await callTool(b.token, "create_purchase_order", { supplier: "Sialkot Sports Works", items: [{ sku: "RICE-BAS-5", quantity: 1 }] });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain('No supplier named "Sialkot Sports Works" in your company');
    const product = await callTool(b.token, "create_purchase_order", { supplier: "Punjab Rice Traders", items: [{ sku: "CRK-BAT-01", quantity: 1 }] });
    expect(product.result.content[0].text).toContain("Unknown SKU(s) in your company: CRK-BAT-01");
    expect(product.result.content[0].text).not.toContain("Cricket");
  });

  it("every query function, run through forTenant, is clean in both directions", async () => {
    expect(await toolMatrix(viaForTenant, QUERIES, b.orgId, A_MARKERS, B_MARKERS)).toEqual([]);
    expect(await toolMatrix(viaForTenant, QUERIES, a.orgId, B_MARKERS, A_MARKERS)).toEqual([]);
  });

  it("PLANTED BUG 2: a query run outside forTenant is caught (it fails closed and loses the company's own data)", async () => {
    const outsideForTenant: Runner = (_orgId, work) => asConnectorWithoutTenant((c) => work(c));
    const findings = await toolMatrix(outsideForTenant, QUERIES, b.orgId, A_MARKERS, B_MARKERS);
    expect(findings).toContain("no tool showed any of my own data");
  });
});

describe("query check: every query keeps its own org_id filter", () => {
  // A query that forgets its company filter (the planted bug 3).
  const forgetsTheCompany: QueryFn = async (c) => (await c.query("SELECT name FROM suppliers ORDER BY name")).rows;

  it("PLANTED BUG 3: the matrix CANNOT catch a missing org_id filter, because row-level security still hides the rows", async () => {
    const findings = await toolMatrix(viaForTenant, { forgetsTheCompany }, b.orgId, A_MARKERS, B_MARKERS);
    expect(findings).toEqual([]); // looks safe...
  });

  it("PLANTED BUG 3: the query check, which bypasses row-level security, does catch it", async () => {
    const findings = await toolMatrix(bypassingRls, { forgetsTheCompany }, b.orgId, A_MARKERS, B_MARKERS);
    expect(findings.join("\n")).toContain('forgetsTheCompany: shows "Sialkot Sports Works"');
  });

  it("every real query behind the tools passes the query check, in both directions", async () => {
    expect(await toolMatrix(bypassingRls, QUERIES, b.orgId, A_MARKERS, B_MARKERS)).toEqual([]);
    expect(await toolMatrix(bypassingRls, QUERIES, a.orgId, B_MARKERS, A_MARKERS)).toEqual([]);
  });
});
