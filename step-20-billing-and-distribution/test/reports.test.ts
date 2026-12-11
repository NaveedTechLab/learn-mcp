import { env } from "cloudflare:workers";
import { introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { APPROVAL_EVENT, buildReport, type ReportParams, sumPage } from "../src/reports";
import { callTool, connect, type Connection, db, seedCompany, sql, uniqueEmail } from "./helpers";

// Step 13: year-end sales reports as a durable Cloudflare Workflow.
//   - the arithmetic (pure): page sums add up to the same report in any order;
//   - the tools end to end: start -> status until awaiting_approval -> approve
//     -> published, with the report's totals matching the sales tools;
//   - durability: a page step that fails is retried and the run still finishes;
//   - authority at run time: the approver demoted (or the starter removed)
//     between approval and publish -> the report is NOT published;
//   - an approval that never comes -> expired.
// Runs are driven with the Workflows test helpers (cloudflare:test):
// disableSleeps skips the 1-second pauses, mockEvent delivers the approval,
// forceEventTimeout makes the wait time out, mockStepError fails a step.

let admin: Connection; // owner (admin) of company A, which has the demo sales
let member: Connection; // a plain member of company A
const YEAR = 2026;

const text = (reply: { result: { content: Array<{ text: string }> } }) => reply.result.content.map((c) => c.text).join("\n");

beforeAll(async () => {
  admin = await connect({ email: uniqueEmail("report-admin"), name: "Report Admin" });
  expect(await seedCompany(admin.orgId)).toBe(125);
  const memberEmail = uniqueEmail("report-member");
  const own = await connect({ email: memberEmail, name: "Report Member" });
  await db()
    .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
    .bind(crypto.randomUUID(), admin.orgId, own.userId, new Date().toISOString())
    .run();
  member = await connect({ email: memberEmail, name: "Report Member", signIn: true, chooseOrg: admin.orgId });
});

const runRow = (orgId: string, runId: string) =>
  sql(async (c) => (await c.query("SELECT status, stage, pages_read, approved_by, refused_reason, report FROM sales_reports WHERE org_id = $1 AND run_id = $2", [orgId, runId])).rows[0]);

/** Records a run the way start_sales_report does, and returns its params. */
async function recordedRun(starter: Connection, year = YEAR) {
  const runId = crypto.randomUUID();
  await sql((c) => c.query("INSERT INTO sales_reports (org_id, run_id, created_by, year) VALUES ($1, $2, $3, $4)", [starter.orgId, runId, starter.userId, year]));
  const params: ReportParams = { kind: "sales_report", envelope: { orgId: starter.orgId, userId: starter.userId, requestId: crypto.randomUUID() }, year };
  return { runId, params };
}

const approvalBy = (who: Connection) => ({ type: APPROVAL_EVENT, payload: { approver: { orgId: who.orgId, userId: who.userId, requestId: crypto.randomUUID() } } });

async function waitForStatus(token: string, runId: string, want: string[]) {
  for (let i = 0; i < 60; i++) {
    const reply = await callTool(token, "get_report_status", { run_id: runId });
    expect(reply.result.isError, text(reply)).toBeFalsy();
    const run = reply.result.structuredContent.runs[0];
    if (want.includes(run.status)) return { reply, run };
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`run ${runId} never reached ${want.join(" or ")}`);
}

describe("the report arithmetic", () => {
  const rows = [
    { order_id: 1, month: "2026-01", customer: "Ali", product: "Bat", quantity: 2, cents: "2000" },
    { order_id: 1, month: "2026-01", customer: "Ali", product: "Ball", quantity: 1, cents: 500 },
    { order_id: 2, month: "2026-03", customer: "Sara", product: "Bat", quantity: 1, cents: 1000 },
  ];

  it("counts an order once however many lines it has, and sums money in cents", () => {
    const p = sumPage(rows);
    expect(p).toMatchObject({ orders: 2, revenueCents: 3500 });
    expect(p.byCustomer.Ali).toEqual({ orders: 1, revenueCents: 2500 });
    expect(p.byProduct.Bat).toEqual({ units: 3, revenueCents: 3000 });
  });

  it("gives the same report whichever way the pages were split (so a retried page can't change it)", () => {
    const whole = buildReport(2026, [sumPage(rows)]);
    const split = buildReport(2026, [sumPage(rows.slice(2)), sumPage(rows.slice(0, 2))]);
    expect(split).toEqual(whole);
    expect(whole.totals).toEqual({ orders: 2, revenue: 35, average_order_value: 17.5 });
    expect(whole.months).toHaveLength(12);
    expect(whole.months[1]).toEqual({ month: "2026-02", orders: 0, revenue: 0 });
    expect(whole.best_month).toBe("2026-01");
    expect(whole.top_products[0]).toEqual({ product: "Bat", units: 3, revenue: 30 });
  });
});

describe("start_sales_report, get_report_status and approve_report", () => {
  it("starts at once with a run id, builds and saves the report, and publishes it only after an admin approves", async () => {
    await using workflow = await introspectWorkflow(env.REPORT_WORKFLOW);
    await workflow.modifyAll(async (m) => {
      await m.disableSleeps();
    });

    // A MEMBER may start a report.
    const started = await callTool(member.token, "start_sales_report", { year: YEAR });
    expect(started.result.isError, text(started)).toBeFalsy();
    const { run_id: runId, status } = started.result.structuredContent;
    expect(status).toBe("running");

    const { run } = await waitForStatus(member.token, runId, ["awaiting_approval"]);
    expect(run).toMatchObject({ stage: "waiting for approval", started_by_you: true, finished: false });
    expect(run.pages_read).toBeGreaterThanOrEqual(1);

    // The saved totals are the same as the sales tools give for the year.
    const aov = await callTool(admin.token, "answer_business_question", { question: "average_order_value", period: String(YEAR) });
    const expected = aov.result.structuredContent.rows[0];
    expect(run.summary.orders).toBe(Number(expected.orders));
    expect(run.summary.revenue).toBeCloseTo(Number(expected.revenue), 2);
    expect(run.summary.top_products.length).toBeLessThanOrEqual(3);

    // A member can't approve; an admin can.
    const refused = await callTool(member.token, "approve_report", { run_id: runId });
    expect(refused.result.isError).toBe(true);
    expect(text(refused)).toContain("only company admins can approve sales reports");

    const approved = await callTool(admin.token, "approve_report", { run_id: runId });
    expect(approved.result.isError, text(approved)).toBeFalsy();
    expect(approved.result.structuredContent).toMatchObject({ approval_sent: true, status: "awaiting_approval" });

    const published = await waitForStatus(admin.token, runId, ["published", "refused", "failed"]);
    expect(published.run.status).toBe("published");
    expect((await runRow(admin.orgId, runId)).approved_by).toBe(admin.userId);

    // Approving again changes nothing.
    const again = await callTool(admin.token, "approve_report", { run_id: runId });
    expect(again.result.structuredContent).toMatchObject({ approval_sent: false, status: "published" });
  });

  it("refuses a future year, and approving a run that is not waiting", async () => {
    const future = await callTool(admin.token, "start_sales_report", { year: new Date().getUTCFullYear() + 1 });
    expect(future.result.isError).toBe(true);
    expect(text(future)).toContain("is in the future");

    const { runId } = await recordedRun(admin); // recorded, never started: still "running"
    const early = await callTool(admin.token, "approve_report", { run_id: runId });
    expect(early.result.isError).toBe(true);
    expect(text(early)).toContain("still building");
  });

  it("lists the company's latest runs without a run id, and says plainly when a run id is unknown", async () => {
    const list = await callTool(admin.token, "get_report_status", {});
    expect(list.result.structuredContent.runs.length).toBeGreaterThan(0);
    const unknown = await callTool(admin.token, "get_report_status", { run_id: crypto.randomUUID() });
    expect(unknown.result.isError).toBe(true);
    expect(text(unknown)).toContain("No report run");
  });
});

describe("durable steps", () => {
  it("retries a page step that fails, and the run still finishes with the same report", async () => {
    const { runId, params } = await recordedRun(admin);
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
      // Page 1 fails twice (say, Neon timed out), then succeeds on the third try.
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon timeout"), 2);
      await m.mockEvent(approvalBy(admin));
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ status: "published" });
    const row = await runRow(admin.orgId, runId);
    expect(row.status).toBe("published");
    expect(row.report.totals.orders).toBeGreaterThan(0);
  });

  it("reports a run whose step keeps failing as failed, with the stage and what to do next", async () => {
    const { runId, params } = await recordedRun(admin);
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
      // More failures than the step's 3 retries.
      await m.mockStepError({ name: "read orders page 1" }, new Error("Neon timeout"), 10);
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    await instance.waitForStatus("errored");
    const reply = await callTool(admin.token, "get_report_status", { run_id: runId });
    const run = reply.result.structuredContent.runs[0];
    expect(run.status).toBe("failed");
    expect(run.error).toContain("Start a new report with start_sales_report");
    expect(run.error).not.toContain("Neon timeout"); // no internals leak to the model
  });

  it("ends as expired when nobody approves in time", async () => {
    const { runId, params } = await recordedRun(admin);
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.forceEventTimeout({ name: "wait for approval" });
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ status: "expired" });
    expect((await runRow(admin.orgId, runId)).status).toBe("expired");
  });
});

describe("authority at run time", () => {
  /** A fresh company with sales, an admin who will approve, and a member who starts. */
  async function company() {
    const owner = await connect({ email: uniqueEmail("rt-owner"), name: "Runtime Owner" });
    await seedCompany(owner.orgId);
    const approverEmail = uniqueEmail("rt-approver");
    const approverOwn = await connect({ email: approverEmail, name: "Runtime Approver" });
    await db()
      .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)`)
      .bind(crypto.randomUUID(), owner.orgId, approverOwn.userId, new Date().toISOString())
      .run();
    const approver = { ...approverOwn, orgId: owner.orgId };
    return { owner, approver };
  }

  it("does NOT publish when the approver is demoted between approval and publish", async () => {
    const { owner, approver } = await company();
    const { runId, params } = await recordedRun(owner);
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      // The approval was given while the approver was an admin ...
      await m.mockEvent(approvalBy(approver));
    });
    // ... and the approver is demoted before the publish step runs.
    await db().prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(approver.userId, owner.orgId).run();
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ status: "refused" });
    const row = await runRow(owner.orgId, runId);
    expect(row.status).toBe("refused");
    expect(row.approved_by).toBeNull();
    expect(row.refused_reason).toContain("no longer an admin");
    // The report was saved (for the record) but never published.
    expect(row.report).not.toBeNull();
  });

  it("does NOT publish when the starter is removed from the company before publish", async () => {
    const { owner, approver } = await company();
    // The approver starts this one; the owner approves.
    const { runId, params } = await recordedRun(approver);
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    // The report is saved while the starter is still a member ...
    await instance.waitForStepResult({ name: "save report" });
    // ... then the starter is removed, and only THEN does an admin approve.
    await db().prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(approver.userId, owner.orgId).run();
    await (await env.REPORT_WORKFLOW.get(runId)).sendEvent(approvalBy(owner));
    await instance.waitForStatus("complete");
    const row = await runRow(owner.orgId, runId);
    expect(row.status).toBe("refused");
    expect(row.approved_by).toBeNull();
    expect(row.refused_reason).toContain("started the report is no longer a member");
  });

  it("does not even save the report when the starter was removed before the run began", async () => {
    const { owner, approver } = await company();
    const { runId, params } = await recordedRun(approver);
    await db().prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(approver.userId, owner.orgId).run();
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    await instance.waitForStatus("complete");
    const row = await runRow(owner.orgId, runId);
    expect(row).toMatchObject({ status: "refused", report: null, pages_read: 0 });
    expect(row.refused_reason).toContain("no longer a member");
  });
});
