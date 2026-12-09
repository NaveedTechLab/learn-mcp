import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index";
import {
  checkRow,
  type ConsumerDeps,
  DEAD_LETTER_REASON,
  handleImportBatch,
  IMPORT_BATCH_SIZE,
  type ImportMessage,
  ImportInputError,
  MAX_IMPORT_ROWS,
  parseCsv,
  planImport,
  retryDelaySeconds,
} from "../src/imports";
import { callTool, connect, type Connection, db, seedCompany, sql, uniqueEmail, callConfirmed } from "./helpers";

// Step 12: background order imports through Cloudflare Queues.
//   - the CSV reader and the batch plan (pure);
//   - the whole path through the tools: bulk_import_orders queues the
//     batches, the queue consumer that Miniflare runs writes them, and
//     get_import_status reports rows done and failed;
//   - the consumer called directly with hand-made batches, to prove the hard
//     cases: a batch delivered twice, the starter removed or demoted between
//     two batches, the dead-letter queue, and errors that must be retried.

const QUEUE = "learn-mcp-step-17-order-imports";
const DLQ = "learn-mcp-step-17-order-imports-dlq";
const text = (reply: { result: { content: Array<{ text: string }> } }) => reply.result.content.map((c) => c.text).join("\n");
const envelope = { orgId: "org-x", userId: "user-x", requestId: "req-x" };

describe("reading the CSV (pure)", () => {
  it("reads quoted values, doubled quotes, CRLF, and keeps spreadsheet line numbers", () => {
    const records = parseCsv('customer,product,quantity,order_date\r\n"Ali, Sons",Bat,2,2026-11-02\r\n\r\n"Say ""hi""",Ball,1,2026-11-03');
    expect(records).toEqual([
      { line: 1, values: ["customer", "product", "quantity", "order_date"] },
      { line: 2, values: ["Ali, Sons", "Bat", "2", "2026-11-02"] },
      // Line 3 is empty: skipped, but still counted.
      { line: 4, values: ['Say "hi"', "Ball", "1", "2026-11-03"] },
    ]);
    expect(() => parseCsv('a,"never closed\nb')).toThrow(ImportInputError);
  });

  it("refuses a wrong header, an empty file and too many rows, and splits the rest into batches of 50", () => {
    expect(() => planImport("company,customer,product,quantity,order_date\nB,x,y,1,2026-01-01", envelope, crypto.randomUUID())).toThrow(/first line must be exactly/);
    expect(() => planImport("customer,product,quantity,order_date\n", envelope, crypto.randomUUID())).toThrow(/no rows/);
    const tooMany = ["customer,product,quantity,order_date", ...Array.from({ length: MAX_IMPORT_ROWS + 1 }, () => "a,b,1,2026-01-01")].join("\n");
    expect(() => planImport(tooMany, envelope, crypto.randomUUID())).toThrow(/at most 500/);

    const csv = [" Customer , PRODUCT,quantity,order_date", ...Array.from({ length: 120 }, (_, i) => `c${i},p,1,2026-01-01`)].join("\n");
    const plan = planImport(csv, envelope, crypto.randomUUID());
    expect(plan.totalRows).toBe(120);
    expect(plan.messages.map((m) => m.rows.length)).toEqual([IMPORT_BATCH_SIZE, IMPORT_BATCH_SIZE, 20]);
    expect(plan.messages.map((m) => m.batch)).toEqual([1, 2, 3]);
    expect(plan.messages[1].rows[0].row).toBe(52);
    // Every message carries the envelope it was given, and nothing from the file decides it.
    for (const m of plan.messages) expect(m.envelope).toEqual(envelope);
  });

  it("checks each row's values, with a reason a person can act on", () => {
    const today = "2026-12-08";
    expect(checkRow(["Ali", "Bat", "3", "2026-11-02"], today)).toEqual({ ok: true, line: { customer: "Ali", product: "Bat", quantity: 3, orderDate: "2026-11-02" } });
    expect(checkRow(["Ali", "Bat", "3"], today)).toMatchObject({ ok: false, reason: expect.stringContaining("Expected 4 values") });
    expect(checkRow(["Ali", "Bat", "2.5", "2026-11-02"], today)).toMatchObject({ ok: false, reason: expect.stringContaining("whole number") });
    expect(checkRow(["Ali", "Bat", "0", "2026-11-02"], today)).toMatchObject({ ok: false });
    expect(checkRow(["Ali", "Bat", "1", "2026-02-30"], today)).toMatchObject({ ok: false, reason: expect.stringContaining("not a real date") });
    expect(checkRow(["Ali", "Bat", "1", "2027-01-01"], today)).toMatchObject({ ok: false, reason: expect.stringContaining("future") });
    expect(checkRow(["", "Bat", "1", "2026-01-01"], today)).toMatchObject({ ok: false, reason: "The customer is empty." });
  });
});

// ---------------------------------------------------------------------------
// Shared set-up for the tool and consumer tests: one admin with the demo sales.
// ---------------------------------------------------------------------------

let admin: Connection;
let customer = "";
let products: string[] = [];

beforeAll(async () => {
  admin = await connect({ email: uniqueEmail("importer"), name: "Importer" });
  expect(await seedCompany(admin.orgId)).toBe(125);
  const names = await sql(async (c) => {
    const cu = await c.query<{ name: string }>("SELECT name FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [admin.orgId]);
    const pr = await c.query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 3", [admin.orgId]);
    return { customer: cu.rows[0].name, products: pr.rows.map((r) => r.name) };
  });
  customer = names.customer;
  products = names.products;
});

const csvLine = (values: string[]) => values.map((v) => (/[",]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v)).join(",");

/** good good rows, then the bad ones (unknown product, bad quantity, future date). */
function sampleCsv(good: number): string {
  const rows = Array.from({ length: good }, (_, i) => csvLine([customer, products[i % products.length], String(i + 1), "2026-11-15"]));
  return [
    "customer,product,quantity,order_date",
    ...rows,
    csvLine([customer, "Flying Carpet", "1", "2026-11-15"]),
    csvLine([customer, products[0], "-4", "2026-11-15"]),
    csvLine([customer, products[0], "1", "2099-01-01"]),
  ].join("\n");
}

const ordersFromImport = (orgId: string, importId: string) =>
  sql(async (c) => Number((await c.query("SELECT count(*) FROM orders WHERE org_id = $1 AND import_id = $2", [orgId, importId])).rows[0].count));
const importRow = (orgId: string, importId: string) =>
  sql(async (c) => (await c.query("SELECT status, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2", [orgId, importId])).rows[0]);

/** Polls get_import_status until the import has finished (the consumer runs in the background). */
async function waitForImport(token: string, importId: string) {
  for (let i = 0; i < 60; i++) {
    const reply = await callTool(token, "get_import_status", { import_id: importId });
    if (reply.result.structuredContent?.imports?.[0]?.finished) return reply;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`import ${importId} did not finish in 30 seconds`);
}

describe("bulk_import_orders and get_import_status, through the queue", () => {
  it("answers at once with an import id, then the consumer writes the good rows and reports the bad ones", async () => {
    const started = await callConfirmed(admin.token, "bulk_import_orders", { csv: sampleCsv(6) });
    expect(started.result.isError, text(started)).toBeFalsy();
    const { import_id: importId, total_rows, status } = started.result.structuredContent;
    expect({ total_rows, status }).toEqual({ total_rows: 9, status: "queued" });

    const done = await waitForImport(admin.token, importId);
    const report = done.result.structuredContent.imports[0];
    expect(report).toMatchObject({ status: "done", finished: true, total_rows: 9, rows_done: 6, rows_failed: 3, rows_waiting: 0 });
    // Line numbers count the header as line 1.
    expect(report.failures.map((f: { row: number }) => f.row)).toEqual([8, 9, 10]);
    expect(report.failures[0].reason).toContain('No product named "Flying Carpet"');
    expect(text(done)).toContain("line 9:");
    expect(await ordersFromImport(admin.orgId, importId)).toBe(6);

    // The imported orders are ordinary orders of this company.
    const listed = await callTool(admin.token, "get_import_status", {});
    expect(listed.result.structuredContent.imports.map((i: { import_id: string }) => i.import_id)).toContain(importId);
  });

  it("refuses a wrong header, and a member who is not an admin, before anything is queued", async () => {
    const wrong = await callConfirmed(admin.token, "bulk_import_orders", { csv: "company,customer,product,quantity,order_date\nX,a,b,1,2026-01-01" });
    expect(wrong.result.isError).toBe(true);
    expect(text(wrong)).toContain("first line must be exactly");

    const member = await connect({ email: uniqueEmail("import-member"), name: "Not An Admin" });
    await db().prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(member.userId, member.orgId).run();
    const refused = await callConfirmed(member.token, "bulk_import_orders", { csv: "customer,product,quantity,order_date\na,b,1,2026-01-01" });
    expect(refused.result.isError).toBe(true);
    expect(text(refused)).toContain("only company admins can import orders");
    expect(await sql(async (c) => Number((await c.query("SELECT count(*) FROM imports WHERE org_id = $1", [member.orgId])).rows[0].count))).toBe(0);
  });

  it("says plainly when an import id is not one of yours", async () => {
    const reply = await callTool(admin.token, "get_import_status", { import_id: crypto.randomUUID() });
    expect(reply.result.isError).toBe(true);
    expect(text(reply)).toContain("No import");
  });
});

// ---------------------------------------------------------------------------
// The consumer, called directly with hand-made batches. The import row is
// created the way the tool creates it, but nothing goes on the real queue,
// so Miniflare's own consumer can't race these tests.
// ---------------------------------------------------------------------------

/** Records an import as the tool would, and returns its messages without sending them. */
async function preparedImport(conn: Connection, csv: string): Promise<{ importId: string; messages: ImportMessage[] }> {
  const importId = crypto.randomUUID();
  const plan = planImport(csv, { orgId: conn.orgId, userId: conn.userId, requestId: crypto.randomUUID() }, importId);
  await sql(async (c) => {
    await c.query("INSERT INTO imports (org_id, import_id, created_by, total_rows, total_batches) VALUES ($1, $2, $3, $4, $5)", [conn.orgId, importId, conn.userId, plan.totalRows, plan.messages.length]);
  });
  return { importId, messages: plan.messages };
}

let messageNo = 0;
/** Delivers messages to the Worker's queue() handler, as Cloudflare would, and returns the ack/retry result. */
async function deliver(queue: string, bodies: unknown[], attempts = 1) {
  const batch = createMessageBatch(queue, bodies.map((body) => ({ id: `m${messageNo++}`, timestamp: Date.now(), attempts, body })));
  const ctx = createExecutionContext();
  await worker.queue?.(batch as MessageBatch<unknown>, env, ctx);
  return getQueueResult(batch, ctx);
}

const goodRows = (n: number) => ["customer,product,quantity,order_date", ...Array.from({ length: n }, (_, i) => csvLine([customer, products[i % products.length], "1", "2026-10-01"]))].join("\n");

describe("the queue consumer", () => {
  it("writes nothing new when the same batch is delivered twice (at-least-once delivery)", async () => {
    const { importId, messages } = await preparedImport(admin, goodRows(5));
    const first = await deliver(QUEUE, [messages[0]]);
    expect(first.explicitAcks).toHaveLength(1);
    expect(await ordersFromImport(admin.orgId, importId)).toBe(5);
    // The same message again (a retry after a lost ack), and two copies at once.
    await deliver(QUEUE, [messages[0]]);
    await Promise.all([deliver(QUEUE, [messages[0]]), deliver(QUEUE, [messages[0]])]);
    expect(await ordersFromImport(admin.orgId, importId)).toBe(5);
    expect((await importRow(admin.orgId, importId)).status).toBe("done");
  });

  it("stops the remaining batches when the starter is REMOVED from the company mid-import", async () => {
    const owner = await connect({ email: uniqueEmail("import-removed"), name: "Removed Midway" });
    expect(await seedCompany(owner.orgId)).toBe(125);
    const { importId, messages } = await preparedImport(owner, goodRows(60));
    expect(messages).toHaveLength(2);

    await deliver(QUEUE, [messages[0]]);
    expect(await ordersFromImport(owner.orgId, importId)).toBe(50);
    // Between the two batches, the person is removed from the company.
    await db().prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(owner.userId, owner.orgId).run();
    const second = await deliver(QUEUE, [messages[1]]);
    // Acked, not retried: retrying would not give the right back.
    expect(second.explicitAcks).toHaveLength(1);
    expect(await ordersFromImport(owner.orgId, importId)).toBe(50);
    const row = await importRow(owner.orgId, importId);
    expect(row.status).toBe("refused");
    expect(row.refused_reason).toContain("no longer a member");
  });

  it("stops the remaining batches when the starter is DEMOTED to member mid-import", async () => {
    const owner = await connect({ email: uniqueEmail("import-demoted"), name: "Demoted Midway" });
    expect(await seedCompany(owner.orgId)).toBe(125);
    const { importId, messages } = await preparedImport(owner, goodRows(55));
    await deliver(QUEUE, [messages[0]]);
    await db().prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(owner.userId, owner.orgId).run();
    await deliver(QUEUE, [messages[1]]);
    expect(await ordersFromImport(owner.orgId, importId)).toBe(50);
    const row = await importRow(owner.orgId, importId);
    expect(row.status).toBe("refused");
    expect(row.refused_reason).toContain("no longer an admin");
  });

  it("marks a dead-lettered batch's rows failed, so the import still finishes", async () => {
    const { importId, messages } = await preparedImport(admin, goodRows(3));
    const result = await deliver(DLQ, [messages[0]], 4);
    expect(result.explicitAcks).toHaveLength(1);
    expect(await ordersFromImport(admin.orgId, importId)).toBe(0);
    const reasons = await sql(async (c) => (await c.query("SELECT DISTINCT reason FROM import_rows WHERE org_id = $1 AND import_id = $2", [admin.orgId, importId])).rows);
    expect(reasons).toEqual([{ reason: DEAD_LETTER_REASON }]);
    expect((await importRow(admin.orgId, importId)).status).toBe("done");
  });

  it("drops a malformed message instead of retrying it forever", async () => {
    const result = await deliver(QUEUE, [{ kind: "order_import_batch", importId: "not-a-uuid" }]);
    expect(result.explicitAcks).toHaveLength(1);
    expect(result.retryMessages).toHaveLength(0);
  });

  it("retries (with a growing delay) when the database or D1 can't be reached, and writes nothing", async () => {
    const { importId, messages } = await preparedImport(admin, goodRows(2));
    const down: ConsumerDeps = {
      recheck: async () => ({ ok: true, role: "admin" }),
      dbFor: async () => {
        throw new Error("connection refused");
      },
    };
    const batch = createMessageBatch(QUEUE, [{ id: "down-1", timestamp: Date.now(), attempts: 2, body: messages[0] }]);
    const ctx = createExecutionContext();
    await handleImportBatch(batch, down);
    const result = await getQueueResult(batch, ctx);
    expect(result.retryMessages.map((m) => m.msgId)).toEqual(["down-1"]);
    expect(result.explicitAcks).toEqual([]);
    // The delay the consumer asks for grows with each attempt, capped at 2 minutes.
    expect([1, 2, 3, 4, 9].map(retryDelaySeconds)).toEqual([10, 20, 40, 80, 120]);
    expect(await ordersFromImport(admin.orgId, importId)).toBe(0);
  });
});
