import { env } from "cloudflare:workers";
import type pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant, type TenantClient } from "../src/db";
import { createOrder, getOrder, listOrders, salesSummary } from "../src/orders";
import { answerQuestion, COMPARISON_NAMES, compareDesigns, QUESTION_NAMES } from "../src/sales";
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

// Company A has the demo sales; company B has a few rows of its own. Each has
// marker names the other must never see.
let a = { token: "", orgId: "" };
let b = { token: "", orgId: "" };
const A_MARKERS = ["Karachi Sports Mart", "Lahore Traders", "Cricket Bat"];
const B_MARKERS = ["Bravo Only Traders", "Bravo Widget", "Bravo Gear"];

beforeAll(async () => {
  a = await connect({ email: uniqueEmail("matrix-a"), name: "Matrix A" });
  b = await connect({ email: uniqueEmail("matrix-b"), name: "Matrix B" });
  expect(await seedCompany(a.orgId)).toBe(125);
  await sql(async (c) => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [b.orgId]);
    const cat = (await c.query("INSERT INTO categories (org_id, code, name) VALUES ($1, 'BRV', 'Bravo Gear') RETURNING category_id", [b.orgId])).rows[0].category_id;
    const prod = (await c.query("INSERT INTO products (org_id, name, category_id, list_price) VALUES ($1, 'Bravo Widget', $2, 999) RETURNING product_id", [b.orgId, cat])).rows[0].product_id;
    const cust = (await c.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Bravo Only Traders', 'buyer@bravo.example', 'Quetta') RETURNING customer_id", [b.orgId])).rows[0].customer_id;
    const ord = (await c.query("INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-9001', $2, '2026-11-15') RETURNING order_id", [b.orgId, cust])).rows[0].order_id;
    await c.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 3, 999)", [b.orgId, ord, prod]);
    await c.query("COMMIT");
  });
});

// ---------------------------------------------------------------------------
// 1. TABLE matrix: every business table, read and write, as the connector.
// ---------------------------------------------------------------------------

const TABLES = ["categories", "products", "customers", "orders", "order_items", "staging.flat_sales", "staging.sales_1nf", "staging.orders_2nf", "staging.products_2nf", "staging.order_lines_2nf", "tenants", "company_settings"];
const B_HAS_ROWS_IN = ["categories", "products", "customers", "orders", "order_items"];

/**
 * Runs as `me` on a connection that is already the connector role inside a
 * transaction. Returns every leak it finds (empty = safe).
 */
async function tableMatrix(c: pg.Client, me: string, other: string, mine: string[]): Promise<string[]> {
  const findings: string[] = [];
  await c.query("SELECT set_config('app.tenant_id', $1, true)", [me]);
  for (const t of TABLES) {
    // A table the connector may not read at all is safe by privilege (the
    // staging 1NF/2NF tables): nothing to probe. security.test.ts pins those rights.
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
  // Write: try to record an order in the OTHER company's name. WITH CHECK must refuse it.
  await c.query("SAVEPOINT probe");
  try {
    await c.query("INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-7777', 1, '2026-12-01')", [other]);
    findings.push("orders: wrote a row for another company");
  } catch (error) {
    if ((error as { code?: string }).code !== "42501") findings.push(`orders: write probe failed for the wrong reason (${(error as { code?: string }).code})`);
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
  ...Object.fromEntries(QUESTION_NAMES.map((q) => [`answer_business_question:${q}`, (c: TenantClient, orgId: string) => answerQuestion(c, q, { orgId, from: null, to: null, limit: 25 })])),
  ...Object.fromEntries(COMPARISON_NAMES.map((n) => [`compare_designs:${n}`, (c: TenantClient, orgId: string) => compareDesigns(c, orgId, n)])),
  "list_orders": (c, orgId) => listOrders(c, orgId, { from: null, to: null, customer: null, product: null }, 50, null),
  "list_orders:filtered": (c, orgId) => listOrders(c, orgId, { from: null, to: null, customer: "a", product: "a" }, 50, null),
  "get_order:SO-1001": (c, orgId) => getOrder(c, orgId, "SO-1001"),
  "get_order:SO-9001": (c, orgId) => getOrder(c, orgId, "SO-9001"),
  ...Object.fromEntries((["month", "product", "customer"] as const).map((g) => [`get_sales_summary:${g}`, (c: TenantClient, orgId: string) => salesSummary(c, orgId, g, null, null, 25)])),
  // create_order with the OTHER company's customer (by email, so the error's
  // echo of the input is not mistaken for a leak) must say "not found".
  "create_order:other's customer": (c, orgId) =>
    createOrder(c, orgId, "matrix-user", {
      customer: orgId === b.orgId ? "orders@karachisportsmart.example" : "buyer@bravo.example",
      items: [{ product: "Some Product", quantity: 1 }],
      orderDate: "2026-12-01",
    }).catch((e: Error) => e.message),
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

// The real runner: forTenant, as the connector, then ROLLBACK (create_order must not leave rows).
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
    const findings = await tableMatrixWith("ALTER POLICY tenant_isolation ON orders WITH CHECK (true)", b.orgId, a.orgId, B_HAS_ROWS_IN);
    expect(findings).toContain("orders: wrote a row for another company");
  });

  it("(a policy with NO WITH CHECK does not leak: Postgres checks new rows with USING)", async () => {
    // Recreate the policy without WITH CHECK, inside the rolled-back transaction.
    const plant = "DROP POLICY tenant_isolation ON orders; CREATE POLICY tenant_isolation ON orders USING (org_id = current_setting('app.tenant_id', true))";
    expect(await tableMatrixWith(plant, b.orgId, a.orgId, B_HAS_ROWS_IN)).toEqual([]);
  });
});

describe("data matrix: every tool", () => {
  it("through the Worker, each company's tool results hold none of the other's data", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ["describe_schema", { include_staging: true }],
      ["list_orders", { page_size: 50 }],
      ["list_orders", { customer: "Karachi", page_size: 50 }],
      ["get_order", { order_no: "SO-1001" }],
      ["get_order", { order_no: "SO-9001" }],
      ["get_sales_summary", { group_by: "customer", limit: 25 }],
      ["get_sales_summary", { group_by: "product", limit: 25 }],
      ["get_sales_summary", { group_by: "month" }],
      ...QUESTION_NAMES.map((q): [string, Record<string, unknown>] => ["answer_business_question", { question: q, limit: 25 }]),
      ...COMPARISON_NAMES.map((n): [string, Record<string, unknown>] => ["compare_designs", { comparison: n }]),
    ];
    for (const [me, theirs, mine] of [[b, A_MARKERS, B_MARKERS], [a, B_MARKERS, A_MARKERS]] as const) {
      let all = "";
      for (const [name, args] of calls) all += JSON.stringify(await callTool(me.token, name, args));
      for (const marker of theirs) expect(all, `leak of "${marker}"`).not.toContain(marker);
      expect(mine.some((m) => all.includes(m))).toBe(true);
    }
  });

  it("'not found' is the same for another company's order as for an order that does not exist", async () => {
    const theirs = await callTool(b.token, "get_order", { order_no: "SO-1001" }); // exists, but in company A
    const missing = await callTool(b.token, "get_order", { order_no: "SO-1999" }); // exists nowhere
    const strip = (t: string) => t.replace(/SO-\d+/g, "SO-#");
    expect(theirs.result.isError).toBe(true);
    expect(strip(theirs.result.content[0].text)).toBe(strip(missing.result.content[0].text));
  });

  it("create_order cannot use another company's customer or product: the same 'not found'", async () => {
    const reply = await callTool(b.token, "create_order", { customer: "Karachi Sports Mart", items: [{ product: "Bravo Widget", quantity: 1 }] });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain('No customer named "Karachi Sports Mart" was found');
    const product = await callTool(b.token, "create_order", { customer: "Bravo Only Traders", items: [{ product: "Cricket Bat (English Willow)", quantity: 1 }] });
    expect(product.result.content[0].text).toContain("No product named");
    expect(product.result.content[0].text).not.toContain("Karachi");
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
  const forgetsTheCompany: QueryFn = async (c) => (await c.query("SELECT name FROM customers ORDER BY name")).rows;

  it("PLANTED BUG 3: the matrix CANNOT catch a missing org_id filter, because row-level security still hides the rows", async () => {
    const findings = await toolMatrix(viaForTenant, { forgetsTheCompany }, b.orgId, A_MARKERS, B_MARKERS);
    expect(findings).toEqual([]); // looks safe...
  });

  it("PLANTED BUG 3: the query check, which bypasses row-level security, does catch it", async () => {
    const findings = await toolMatrix(bypassingRls, { forgetsTheCompany }, b.orgId, A_MARKERS, B_MARKERS);
    expect(findings.join("\n")).toContain('forgetsTheCompany: shows "Karachi Sports Mart"');
  });

  it("every real query behind the tools passes the query check, in both directions", async () => {
    expect(await toolMatrix(bypassingRls, QUERIES, b.orgId, A_MARKERS, B_MARKERS)).toEqual([]);
    expect(await toolMatrix(bypassingRls, QUERIES, a.orgId, B_MARKERS, A_MARKERS)).toEqual([]);
  });
});
