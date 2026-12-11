import { env } from "cloudflare:workers";
import { introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { CONFIRMATION_EVENT, type ReportParams } from "../../src/reports";
import { CONFIRM_KEY } from "../../src/tasks";
import { connect, type Connection, db, makeDedicated, rpcRaw, seedCompany, sql, sqlDedicated, taskRpc, uniqueEmail } from "../helpers";

// Cross-tenant suite for MCP tasks (step 14). A task id is a bearer-like
// handle, so EVERY task request (tasks/get, tasks/update, tasks/cancel) is
// checked against the caller's verified company AND user. A task id from
// another company, or a colleague's, gets exactly the answer of an id that
// never existed, and touching it changes nothing.
//
// And authority at run time: a long report waits in input_required, maybe
// for hours. When the answer arrives, the run re-checks in D1 that it comes
// from the starter and that the starter is STILL a member. A starter removed
// while the task waited -> the task is cancelled with a clear reason.

let a: Connection; // company A (shared), owner
let colleague: Connection; // a member of company A
let b: Connection; // company B (DEDICATED), owner

const LONG = { from_month: "2025-07", to_month: "2026-12" };
const NOT_FOUND = { code: -32602, message: "Task not found" };

beforeAll(async () => {
  a = await connect({ email: uniqueEmail("task-a"), name: "Task A" });
  await seedCompany(a.orgId);
  const email = uniqueEmail("task-colleague");
  const own = await connect({ email, name: "Task Colleague" });
  await db()
    .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
    .bind(crypto.randomUUID(), a.orgId, own.userId, new Date().toISOString())
    .run();
  colleague = await connect({ email, name: "Task Colleague", signIn: true, chooseOrg: a.orgId });
  b = await connect({ email: uniqueEmail("task-b"), name: "Task B" });
  await makeDedicated(b.orgId);
  await seedCompany(b.orgId, "dedicated");
});

async function waitForTask(token: string, taskId: string, want: string[]) {
  for (let i = 0; i < 80; i++) {
    const reply = await taskRpc(token, "tasks/get", { taskId });
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    if (want.includes(reply.result.status)) return reply.result;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`task ${taskId} never reached ${want.join(" or ")}`);
}

describe("a task id from another company, or a colleague's", () => {
  it("is refused by tasks/get, tasks/update and tasks/cancel exactly like an unknown id, and nothing changes", async () => {
    await using workflow = await introspectWorkflow(env.REPORT_WORKFLOW);
    await workflow.modifyAll(async (m) => {
      await m.disableSleeps();
    });
    const taskId = (await taskRpc(a.token, "tools/call", { name: "generate_sales_report", arguments: LONG })).result.taskId;
    await waitForTask(a.token, taskId, ["input_required"]);

    for (const outsider of [b, colleague]) {
      expect((await taskRpc(outsider.token, "tasks/get", { taskId })).error).toEqual(NOT_FOUND);
      expect((await taskRpc(outsider.token, "tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } } })).error).toEqual(NOT_FOUND);
      expect((await taskRpc(outsider.token, "tasks/cancel", { taskId })).error).toEqual(NOT_FOUND);
    }
    // The same answer as a task id that never existed: nothing to tell them apart.
    expect((await taskRpc(b.token, "tasks/get", { taskId: crypto.randomUUID() })).error).toEqual(NOT_FOUND);

    // A's task is untouched: still waiting, its Workflow still alive.
    expect((await taskRpc(a.token, "tasks/get", { taskId })).result.status).toBe("input_required");
    expect((await (await env.REPORT_WORKFLOW.get(taskId)).status()).status).not.toBe("terminated");
    await taskRpc(a.token, "tasks/cancel", { taskId });
  });

  it("keeps a dedicated company's task in its own database, out of the shared one", async () => {
    await using workflow = await introspectWorkflow(env.REPORT_WORKFLOW);
    await workflow.modifyAll(async (m) => {
      await m.disableSleeps();
    });
    const taskId = (await taskRpc(b.token, "tools/call", { name: "generate_sales_report", arguments: { year: 2026 } })).result.taskId;
    const task = await waitForTask(b.token, taskId, ["completed", "failed", "cancelled"]);
    expect(task.status).toBe("completed");
    expect(task.result.structuredContent.run.summary.orders).toBeGreaterThan(0);
    const inDedicated = await sqlDedicated(async (c) => (await c.query("SELECT count(*) AS n FROM sales_reports WHERE run_id = $1", [taskId])).rows[0].n);
    const inShared = await sql(async (c) => (await c.query("SELECT count(*) AS n FROM sales_reports WHERE run_id = $1", [taskId])).rows[0].n);
    expect([Number(inDedicated), Number(inShared)]).toEqual([1, 0]);
    // And A can't see it.
    expect((await taskRpc(a.token, "tasks/get", { taskId })).error).toEqual(NOT_FOUND);
  });
});

describe("authority at run time while a task waits in input_required", () => {
  /** A fresh company, and a member who starts a long report as a task (recorded as the tool does). */
  async function waitingTask() {
    const owner = await connect({ email: uniqueEmail("rt-task-owner"), name: "RT Owner" });
    await seedCompany(owner.orgId);
    const email = uniqueEmail("rt-task-starter");
    const own = await connect({ email, name: "RT Starter" });
    await db()
      .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)`)
      .bind(crypto.randomUUID(), owner.orgId, own.userId, new Date().toISOString())
      .run();
    const starter = await connect({ email, name: "RT Starter", signIn: true, chooseOrg: owner.orgId });
    const runId = crypto.randomUUID();
    await sql((c) =>
      c.query("INSERT INTO sales_reports (org_id, run_id, created_by, year, period_start, months) VALUES ($1, $2, $3, 2025, '2025-07-01', 18)", [owner.orgId, runId, starter.userId]),
    );
    const params: ReportParams = {
      kind: "sales_report",
      envelope: { orgId: owner.orgId, userId: starter.userId, requestId: crypto.randomUUID() },
      year: 2025,
      period: { start: "2025-07", months: 18 },
      confirmFirst: true,
    };
    return { owner, starter, runId, params };
  }

  const answerFrom = (who: { orgId: string; userId: string }, confirmed = true) => ({
    type: CONFIRMATION_EVENT,
    payload: { responder: { orgId: who.orgId, userId: who.userId, requestId: crypto.randomUUID() }, confirmed },
  });
  const row = (orgId: string, runId: string) =>
    sql(async (c) => (await c.query("SELECT status, cancelled_reason, pages_read, report FROM sales_reports WHERE org_id = $1 AND run_id = $2", [orgId, runId])).rows[0]);

  it("cancels the task, with a clear reason, when the starter was REMOVED while it waited", async () => {
    const { owner, starter, runId, params } = await waitingTask();
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    await instance.waitForStepResult({ name: "ask for confirmation" });
    expect((await taskRpc(starter.token, "tasks/get", { taskId: runId })).result.status).toBe("input_required");

    // Removed while the task waits ...
    await db().prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(starter.userId, owner.orgId).run();
    // ... and their (earlier) yes arrives afterwards.
    await (await env.REPORT_WORKFLOW.get(runId)).sendEvent(answerFrom({ orgId: owner.orgId, userId: starter.userId }));
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ status: "cancelled" });
    const r = await row(owner.orgId, runId);
    expect(r).toMatchObject({ status: "cancelled", pages_read: 0, report: null });
    expect(r.cancelled_reason).toContain("no longer a member");
    // The removed user can't reach the server at all any more.
    const { response } = await rpcRaw(starter.token, "tasks/get", { taskId: runId });
    expect(response.status).toBe(403);
  });

  it("goes on when the starter was DEMOTED (admin to member) while it waited: the re-check reads the CURRENT role, and member is enough", async () => {
    const { owner, starter, runId, params } = await waitingTask();
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.forceEventTimeout({ name: "wait for approval" });
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    await instance.waitForStepResult({ name: "ask for confirmation" });
    await db().prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(starter.userId, owner.orgId).run();
    await (await env.REPORT_WORKFLOW.get(runId)).sendEvent(answerFrom({ orgId: owner.orgId, userId: starter.userId }));
    await instance.waitForStepResult({ name: "save report" });
    expect((await row(owner.orgId, runId)).report).not.toBeNull();
  });

  it("cancels the task when the answer comes from someone other than the starter, even in the same company", async () => {
    const { owner, runId, params } = await waitingTask();
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.mockEvent(answerFrom({ orgId: owner.orgId, userId: owner.userId }));
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    await instance.waitForStatus("complete");
    const r = await row(owner.orgId, runId);
    expect(r.status).toBe("cancelled");
    expect(r.cancelled_reason).toContain("did not come from the person who started");
  });

  it("cancels the task when nobody answers in time", async () => {
    const { owner, runId, params } = await waitingTask();
    await using instance = await introspectWorkflowInstance(env.REPORT_WORKFLOW, runId);
    await instance.modify(async (m) => {
      await m.disableSleeps();
      await m.forceEventTimeout({ name: "wait for confirmation" });
    });
    await env.REPORT_WORKFLOW.create({ id: runId, params });
    await instance.waitForStatus("complete");
    const r = await row(owner.orgId, runId);
    expect(r.status).toBe("cancelled");
    expect(r.cancelled_reason).toContain("Nobody confirmed");
  });
});
