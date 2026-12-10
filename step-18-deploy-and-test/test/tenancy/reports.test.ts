import { env } from "cloudflare:workers";
import { introspectWorkflowInstance } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { APPROVAL_EVENT, type ReportParams } from "../../src/reports";
import { callTool, connect, type Connection, makeDedicated, seedCompany, sql, sqlDedicated, uniqueEmail } from "../helpers";

// Cross-tenant suite for the report Workflow (step 13). A Workflow run has no
// token: its company and user come from the tenant ENVELOPE in its params,
// set by start_sales_report from the verified context, and the approval event
// carries the approver's envelope. These tests forge params, events and run
// ids to read, approve or write another company's report. Every attempt must
// fail, and the dedicated company's report must live only in its own database.

let a: Connection; // shared tier
let b: Connection; // dedicated tier
const YEAR = 2026;

const text = (reply: { result: { content: Array<{ text: string }> } }) => reply.result.content.map((c) => c.text).join("\n");

beforeAll(async () => {
  a = await connect({ email: uniqueEmail("rep-a"), name: "Report A" });
  b = await connect({ email: uniqueEmail("rep-b"), name: "Report B" });
  expect(await seedCompany(a.orgId)).toBe(125);
  // B is dedicated BEFORE it gets data: its rows live only in its own database.
  await makeDedicated(b.orgId);
  expect(await seedCompany(b.orgId, "dedicated")).toBe(125);
});

type Db = "shared" | "dedicated";
const on = (database: Db) => (database === "shared" ? sql : sqlDedicated);

async function recordedRun(starter: Connection, database: Db = "shared") {
  const runId = crypto.randomUUID();
  await on(database)((c) => c.query("INSERT INTO sales_reports (org_id, run_id, created_by, year) VALUES ($1, $2, $3, $4)", [starter.orgId, runId, starter.userId, YEAR]));
  const params: ReportParams = { kind: "sales_report", envelope: { orgId: starter.orgId, userId: starter.userId, requestId: crypto.randomUUID() }, year: YEAR };
  return { runId, params };
}

const runRow = (orgId: string, runId: string, database: Db = "shared") =>
  on(database)(async (c) => (await c.query("SELECT org_id, status, approved_by, refused_reason, report FROM sales_reports WHERE run_id = $1", [runId])).rows.find((r) => r.org_id === orgId));

const countRuns = (runId: string, database: Db) => on(database)(async (c) => Number((await c.query("SELECT count(*) FROM sales_reports WHERE run_id = $1", [runId])).rows[0].count));

const approval = (who: { orgId: string; userId: string }) => ({ type: APPROVAL_EVENT, payload: { approver: { ...who, requestId: crypto.randomUUID() } } });

describe("forged runs and events", () => {
  it("a run whose params carry company B's envelope can't read or write company A's run", async () => {
    const { runId } = await recordedRun(a);
    const forged: ReportParams = { kind: "sales_report", envelope: { orgId: b.orgId, userId: b.userId, requestId: "forged" }, year: YEAR };
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params: forged });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ status: "refused" });
    // A's row is untouched, and nothing was written in B's database either.
    expect(await runRow(a.orgId, runId)).toMatchObject({ status: "running", report: null });
    expect(await countRuns(runId, "dedicated")).toBe(0);
  });

  it("A's company with B's user (not a member of A) is refused before anything is read", async () => {
    const { runId } = await recordedRun(a);
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params: { kind: "sales_report", envelope: { orgId: a.orgId, userId: b.userId, requestId: "forged" }, year: YEAR } });
    await instance.waitForStatus("complete");
    const row = await runRow(a.orgId, runId);
    // It is A's own run row, so it is marked refused, but no report was built.
    expect(row).toMatchObject({ status: "refused", report: null });
  });

  it("an approval sent by company B's admin does not publish company A's report", async () => {
    const { runId, params } = await recordedRun(a);
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.mockEvent(approval(b));
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    await instance.waitForStatus("complete");
    const row = await runRow(a.orgId, runId);
    expect(row).toMatchObject({ status: "refused", approved_by: null });
    expect(row.refused_reason).toContain("another company");
  });

  it("an approval naming A's company but B's user (not a member of A) does not publish", async () => {
    const { runId, params } = await recordedRun(a);
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.mockEvent(approval({ orgId: a.orgId, userId: b.userId }));
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    await instance.waitForStatus("complete");
    expect(await runRow(a.orgId, runId)).toMatchObject({ status: "refused", approved_by: null });
  });
});

describe("tools refuse another company's runs", () => {
  it("get_report_status and approve_report never show or approve company A's run to company B", async () => {
    const { runId, params } = await recordedRun(a);
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    await instance.waitForStepResult({ name: "save report" });

    const mine = await callTool(a.token, "get_report_status", { run_id: runId });
    expect(mine.result.structuredContent.runs[0].status).toBe("awaiting_approval");
    const topCustomer = mine.result.structuredContent.runs[0].summary.top_customers[0].customer as string;

    const theirs = await callTool(b.token, "get_report_status", { run_id: runId });
    expect(theirs.result.isError).toBe(true);
    expect(text(theirs)).not.toContain(topCustomer);
    const list = await callTool(b.token, "get_report_status", {});
    expect(JSON.stringify(list.result.structuredContent)).not.toContain(runId);

    // B is an admin of ITS company, but A's run is not found there.
    const approve = await callTool(b.token, "approve_report", { run_id: runId });
    expect(approve.result.isError).toBe(true);
    expect(text(approve)).toContain("No report run");
    expect((await runRow(a.orgId, runId)).status).toBe("awaiting_approval");
  });
});

describe("tiers", () => {
  it("a dedicated company's report is read from and saved to its own database only", async () => {
    const { runId, params } = await recordedRun(b, "dedicated");
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.mockEvent(approval(b));
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    await instance.waitForStatus("complete");
    const row = await runRow(b.orgId, runId, "dedicated");
    expect(row).toMatchObject({ status: "published", approved_by: b.userId });
    expect(row.report.totals.orders).toBeGreaterThan(0);
    expect(await countRuns(runId, "shared")).toBe(0);
  });
});
