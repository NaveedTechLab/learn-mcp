import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../../src/index";
import { type ImportMessage, planImport } from "../../src/imports";
import { callTool, connect, type Connection, makeDedicated, seedCompany, sql, sqlDedicated, uniqueEmail } from "../helpers";

// Cross-tenant suite for background imports (step 12). A queue message has
// no token: the company and user come from its tenant ENVELOPE, set by the
// tool from the verified context. These tests forge envelopes and import ids
// to try to write into, finish, refuse or read another company's import.
// Every attempt must fail, and the dedicated company's rows must land only
// in its own database.

const QUEUE = "learn-mcp-step-18-order-imports";
let a: Connection; // shared tier
let b: Connection; // dedicated tier
let aCustomer = "";
let aProduct = "";

const text = (reply: { result: { content: Array<{ text: string }> } }) => reply.result.content.map((c) => c.text).join("\n");

beforeAll(async () => {
  a = await connect({ email: uniqueEmail("imp-a"), name: "Import A" });
  b = await connect({ email: uniqueEmail("imp-b"), name: "Import B" });
  expect(await seedCompany(a.orgId)).toBe(125);
  // B is dedicated BEFORE it gets data: its rows live only in its own database.
  await makeDedicated(b.orgId);
  expect(await seedCompany(b.orgId, "dedicated")).toBe(125);
  ({ aCustomer, aProduct } = await sql(async (c) => ({
    aCustomer: (await c.query("SELECT name FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [a.orgId])).rows[0].name as string,
    aProduct: (await c.query("SELECT name FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [a.orgId])).rows[0].name as string,
  })));
});

const csv = (n: number) => ["customer,product,quantity,order_date", ...Array.from({ length: n }, () => `${aCustomer},${aProduct},1,2026-10-01`)].join("\n");

async function preparedImport(conn: Connection, rows: number, database: "shared" | "dedicated" = "shared") {
  const importId = crypto.randomUUID();
  const plan = planImport(csv(rows), { orgId: conn.orgId, userId: conn.userId, requestId: crypto.randomUUID() }, importId);
  await (database === "shared" ? sql : sqlDedicated)((c) =>
    c.query("INSERT INTO imports (org_id, import_id, created_by, total_rows, total_batches) VALUES ($1, $2, $3, $4, $5)", [conn.orgId, importId, conn.userId, plan.totalRows, plan.messages.length]),
  );
  return { importId, messages: plan.messages };
}

let n = 0;
async function deliver(bodies: ImportMessage[], attempts = 1) {
  const batch = createMessageBatch(QUEUE, bodies.map((body) => ({ id: `t${n++}`, timestamp: Date.now(), attempts, body })));
  const ctx = createExecutionContext();
  await worker.queue?.(batch as MessageBatch<unknown>, env, ctx);
  return getQueueResult(batch, ctx);
}

const importState = (orgId: string, importId: string, database: "shared" | "dedicated" = "shared") =>
  (database === "shared" ? sql : sqlDedicated)(async (c) => ({
    status: (await c.query("SELECT status FROM imports WHERE org_id = $1 AND import_id = $2", [orgId, importId])).rows[0]?.status as string | undefined,
    rows: Number((await c.query("SELECT count(*) FROM import_rows WHERE import_id = $1", [importId])).rows[0].count),
    orders: Number((await c.query("SELECT count(*) FROM orders WHERE import_id = $1", [importId])).rows[0].count),
  }));

describe("forged envelopes", () => {
  it("a message carrying company B's envelope can't write into company A's import", async () => {
    const { importId, messages } = await preparedImport(a, 3);
    const forged = { ...messages[0], envelope: { orgId: b.orgId, userId: b.userId, requestId: "forged" } };
    // Not found for B: retried (the import may not be committed yet) ...
    expect((await deliver([forged])).retryMessages).toHaveLength(1);
    // ... and dropped on the last try. Either way nothing is written anywhere.
    expect((await deliver([forged], 3)).explicitAcks).toHaveLength(1);
    expect(await importState(a.orgId, importId)).toEqual({ status: "queued", rows: 0, orders: 0 });
    expect(await importState(b.orgId, importId, "dedicated")).toEqual({ status: undefined, rows: 0, orders: 0 });
  });

  it("A's company with B's user id (B is not a member of A) can't write, finish or refuse A's import", async () => {
    const { importId, messages } = await preparedImport(a, 2);
    const forged = { ...messages[0], envelope: { orgId: a.orgId, userId: b.userId, requestId: "forged" } };
    await deliver([forged], 3);
    expect(await importState(a.orgId, importId)).toEqual({ status: "queued", rows: 0, orders: 0 });
    // The real message still works afterwards.
    await deliver([messages[0]]);
    expect(await importState(a.orgId, importId)).toEqual({ status: "done", rows: 2, orders: 2 });
  });

  it("the company always comes from the envelope: a CSV naming another company's customer only fails that row", async () => {
    // A's customer name is unknown in a company that has none by that name.
    const fresh = await connect({ email: uniqueEmail("imp-empty"), name: "Empty Co" });
    const { importId, messages } = await preparedImport(fresh, 1);
    await deliver([messages[0]]);
    const reason = await sql(async (c) => (await c.query("SELECT reason FROM import_rows WHERE org_id = $1 AND import_id = $2", [fresh.orgId, importId])).rows[0].reason as string);
    expect(reason).toContain("No customer named");
    expect((await importState(a.orgId, importId)).orders).toBe(0);
  });
});

describe("tiers and status", () => {
  it("a dedicated company's import is written to its own database only", async () => {
    const bCustomer = await sqlDedicated(async (c) => (await c.query("SELECT name FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [b.orgId])).rows[0].name as string);
    const bProduct = await sqlDedicated(async (c) => (await c.query("SELECT name FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [b.orgId])).rows[0].name as string);
    const importId = crypto.randomUUID();
    const plan = planImport(`customer,product,quantity,order_date\n${bCustomer},${bProduct},2,2026-10-02`, { orgId: b.orgId, userId: b.userId, requestId: "r" }, importId);
    await sqlDedicated((c) => c.query("INSERT INTO imports (org_id, import_id, created_by, total_rows, total_batches) VALUES ($1, $2, $3, 1, 1)", [b.orgId, importId, b.userId]));
    await deliver(plan.messages);
    expect(await importState(b.orgId, importId, "dedicated")).toEqual({ status: "done", rows: 1, orders: 1 });
    // Nothing of it in the shared database.
    expect(await importState(b.orgId, importId, "shared")).toEqual({ status: undefined, rows: 0, orders: 0 });
  });

  it("get_import_status never shows another company's import", async () => {
    const { importId, messages } = await preparedImport(a, 1);
    await deliver(messages);
    const mine = await callTool(a.token, "get_import_status", { import_id: importId });
    expect(mine.result.structuredContent.imports[0].rows_done).toBe(1);
    const theirs = await callTool(b.token, "get_import_status", { import_id: importId });
    expect(theirs.result.isError).toBe(true);
    expect(text(theirs)).not.toContain(aCustomer);
    const list = await callTool(b.token, "get_import_status", {});
    expect(JSON.stringify(list.result.structuredContent)).not.toContain(importId);
  });
});
