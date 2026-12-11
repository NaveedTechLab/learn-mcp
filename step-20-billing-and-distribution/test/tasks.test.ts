import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { addMonths, buildReport, periodRange, sumPage } from "../src/reports";
import { CONFIRM_KEY, TASKS_EXTENSION_ID } from "../src/tasks";
import { callTool, connect, type Connection, rpc, rpcRaw, seedCompany, sql, taskRpc, uniqueEmail, callConfirmed } from "./helpers";

// Step 14: the report Workflow as an MCP TASK (io.modelcontextprotocol/tasks).
//   - the server declares the extension in server/discover;
//   - a client WITH tasks gets a task handle at once (taskId = run_id = the
//     Workflow instance id), follows it with tasks/get, and gets the saved
//     report as the task's result;
//   - a report of more than 12 months waits in input_required with a form
//     elicitation; tasks/update answers it (yes -> it runs, no -> cancelled);
//   - tasks/cancel TERMINATES the Workflow instance;
//   - a client WITHOUT tasks gets the step 13 behaviour (a run_id, the plain
//     status tool, cancel_sales_report), and the two-call fallback for a long
//     report;
//   - tasks/result does not exist in this version (-32601).
// The cross-tenant and run-time authority tests are in test/tenancy/tasks.test.ts.

let user: Connection; // owner of a company with the demo sales (2025-12 to 2026-11)

const text = (reply: { result: { content: Array<{ text: string }> } }) => reply.result.content.map((c) => c.text).join("\n");
const LONG = { from_month: "2025-07", to_month: "2026-12" }; // 18 months

beforeAll(async () => {
  user = await connect({ email: uniqueEmail("tasks"), name: "Task User" });
  expect(await seedCompany(user.orgId)).toBe(125);
});

/** Polls tasks/get until the task reaches one of the wanted statuses. */
async function waitForTask(token: string, taskId: string, want: string[]) {
  const seen: string[] = [];
  for (let i = 0; i < 80; i++) {
    const reply = await taskRpc(token, "tasks/get", { taskId });
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    seen.push(reply.result.statusMessage);
    if (want.includes(reply.result.status)) return { task: reply.result, seen };
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`task ${taskId} never reached ${want.join(" or ")}`);
}

const runRow = (orgId: string, runId: string) =>
  sql(async (c) => (await c.query("SELECT status, stage, pages_read, orders_in_period, months, confirmed_by, cancelled_reason, report FROM sales_reports WHERE org_id = $1 AND run_id = $2", [orgId, runId])).rows[0]);

describe("the report arithmetic over any run of months", () => {
  it("lists every month of an 18-month period, across the year end", () => {
    const period = { start: "2025-07", months: 18 };
    expect(periodRange(period)).toEqual(["2025-07-01", "2027-01-01"]);
    expect(addMonths("2025-12", 1)).toBe("2026-01");
    const rows = [{ order_id: 1, month: "2025-12", customer: "Ali", product: "Bat", quantity: 1, cents: 1000 }];
    const report = buildReport(2025, [sumPage(rows)], period);
    expect(report.months).toHaveLength(18);
    expect(report.months[0].month).toBe("2025-07");
    expect(report.months[17].month).toBe("2026-12");
    expect(report.period).toEqual({ from: "2025-07", to: "2026-12", months: 18 });
    expect(report.best_month).toBe("2025-12");
  });
});

describe("the Tasks extension", () => {
  it("is declared in server/discover", async () => {
    const reply = await rpc(user.token, "server/discover", {});
    expect(reply.result.capabilities.extensions[TASKS_EXTENSION_ID]).toEqual({});
  });

  it("answers a tasks-capable client with a task handle at once, and tasks/get returns the saved report as its result", async () => {
    await using workflow = await introspectWorkflow(env.REPORT_WORKFLOW);
    await workflow.modifyAll(async (m) => {
      await m.disableSleeps();
    });
    const created = await taskRpc(user.token, "tools/call", { name: "generate_sales_report", arguments: { year: 2026 } });
    const handle = created.result;
    expect(handle).toMatchObject({ resultType: "task", status: "working", ttlMs: null });
    expect(handle.taskId).toMatch(/^[0-9a-f-]{36}$/);
    expect(handle.pollIntervalMs).toBeGreaterThan(0);
    expect(handle.createdAt).toMatch(/Z$/);
    // The task is durable before the answer: its row exists already.
    expect((await runRow(user.orgId, handle.taskId)).status).toBeDefined();
    // The task handle IS the Workflow instance id.
    expect(["queued", "running", "waiting", "complete"]).toContain((await (await env.REPORT_WORKFLOW.get(handle.taskId)).status()).status);

    const { task } = await waitForTask(user.token, handle.taskId, ["completed", "failed", "cancelled"]);
    expect(task.status).toBe("completed");
    expect(task.result.isError).toBeFalsy();
    const run = task.result.structuredContent.run;
    expect(run).toMatchObject({ run_id: handle.taskId, status: "awaiting_approval", period: { from: "2026-01", to: "2026-12", months: 12 } });
    // Progress came from real stages: every page counted was read.
    expect(run.pages_total).toBeGreaterThanOrEqual(1);
    expect(run.pages_read).toBe(run.pages_total);
    // The same totals as the sales tools give for the year.
    const aov = await callTool(user.token, "answer_business_question", { question: "average_order_value", period: "2026" });
    expect(run.summary.orders).toBe(Number(aov.result.structuredContent.rows[0].orders));
    expect(text({ result: task.result })).toContain("awaiting approval");
  });

  it("pauses a report of more than 12 months in input_required with a form elicitation, and runs it after tasks/update says yes", async () => {
    await using workflow = await introspectWorkflow(env.REPORT_WORKFLOW);
    await workflow.modifyAll(async (m) => {
      await m.disableSleeps();
    });
    const created = await taskRpc(user.token, "tools/call", { name: "generate_sales_report", arguments: LONG });
    const taskId = created.result.taskId;

    const { task } = await waitForTask(user.token, taskId, ["input_required"]);
    const ask = task.inputRequests[CONFIRM_KEY];
    expect(ask.method).toBe("elicitation/create");
    expect(ask.params.mode).toBe("form");
    expect(ask.params.message).toContain("18 months");
    expect(ask.params.message).toContain("125 orders");
    expect(ask.params.requestedSchema.properties.confirm.type).toBe("boolean");
    // Nothing has been read while it waits.
    expect(await runRow(user.orgId, taskId)).toMatchObject({ status: "awaiting_confirmation", pages_read: 0, orders_in_period: 125 });

    const ack = await taskRpc(user.token, "tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } } });
    expect(ack.error).toBeUndefined();
    expect(ack.result.resultType).toBe("complete");

    const done = await waitForTask(user.token, taskId, ["completed", "failed", "cancelled"]);
    expect(done.task.status).toBe("completed");
    expect(done.task.result.structuredContent.run.period).toEqual({ from: "2025-07", to: "2026-12", months: 18 });
    expect(done.task.result.structuredContent.run.summary.months).toHaveLength(18);
    expect((await runRow(user.orgId, taskId)).confirmed_by).toBe(user.userId);
  });

  it("cancels the task when the user answers no", async () => {
    await using workflow = await introspectWorkflow(env.REPORT_WORKFLOW);
    await workflow.modifyAll(async (m) => {
      await m.disableSleeps();
    });
    const taskId = (await taskRpc(user.token, "tools/call", { name: "generate_sales_report", arguments: LONG })).result.taskId;
    await waitForTask(user.token, taskId, ["input_required"]);
    await taskRpc(user.token, "tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: { action: "decline" } } });
    const { task } = await waitForTask(user.token, taskId, ["cancelled", "completed", "failed"]);
    expect(task.status).toBe("cancelled");
    expect(task.statusMessage).toContain("chose not to build");
    expect((await runRow(user.orgId, taskId)).report).toBeNull();
  });

  it("tasks/cancel terminates the task's Workflow run, and cancelling a finished task changes nothing", async () => {
    await using workflow = await introspectWorkflow(env.REPORT_WORKFLOW);
    await workflow.modifyAll(async (m) => {
      await m.disableSleeps();
    });
    const taskId = (await taskRpc(user.token, "tools/call", { name: "generate_sales_report", arguments: LONG })).result.taskId;
    await waitForTask(user.token, taskId, ["input_required"]);

    const ack = await taskRpc(user.token, "tasks/cancel", { taskId });
    expect(ack.error).toBeUndefined();
    expect(ack.result.resultType).toBe("complete");
    // The Workflow instance itself was stopped, not only the row.
    expect((await (await env.REPORT_WORKFLOW.get(taskId)).status()).status).toBe("terminated");
    const { task } = await waitForTask(user.token, taskId, ["cancelled"]);
    expect(task.statusMessage).toContain("Cancelled by the person who started it");
    expect(await runRow(user.orgId, taskId)).toMatchObject({ status: "cancelled", report: null });

    // Cancelling again: still cancelled, no error.
    expect((await taskRpc(user.token, "tasks/cancel", { taskId })).error).toBeUndefined();
    expect((await taskRpc(user.token, "tasks/get", { taskId })).result.status).toBe("cancelled");
  });

  it("has no tasks/result (removed in this version) and answers an unknown task id with -32602", async () => {
    const { body } = await rpcRaw(user.token, "tasks/result", { taskId: crypto.randomUUID() });
    expect(body.error.code).toBe(-32601);
    const unknown = await taskRpc(user.token, "tasks/get", { taskId: crypto.randomUUID() });
    expect(unknown.error).toEqual({ code: -32602, message: "Task not found" });
    const notUuid = await taskRpc(user.token, "tasks/get", { taskId: "../../etc/passwd" });
    expect(notUuid.error).toEqual({ code: -32602, message: "Task not found" });
  });
});

describe("the fallback for clients without tasks", () => {
  it("answers with a run_id the step 13 status tool follows, never a task", async () => {
    await using workflow = await introspectWorkflow(env.REPORT_WORKFLOW);
    await workflow.modifyAll(async (m) => {
      await m.disableSleeps();
    });
    const reply = await callTool(user.token, "generate_sales_report", { year: 2026 });
    expect(reply.result.resultType).toBe("complete");
    expect(reply.result.taskId).toBeUndefined();
    const runId = reply.result.structuredContent.run_id;
    expect(text(reply)).toContain("get_report_status");
    for (let i = 0; i < 80; i++) {
      const status = await callTool(user.token, "get_report_status", { run_id: runId });
      if (status.result.structuredContent.runs[0].status === "awaiting_approval") return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error("the fallback run never finished");
  });

  it("asks before a report of more than 12 months (the two-call fallback), and starts nothing until confirmed", async () => {
    const before = await sql(async (c) => Number((await c.query("SELECT count(*) AS n FROM sales_reports WHERE org_id = $1", [user.orgId])).rows[0].n));
    const ask = await callTool(user.token, "generate_sales_report", LONG);
    expect(ask.result.isError).toBeFalsy();
    expect(ask.result.structuredContent.needs_confirmation).toBe(true);
    expect(text(ask)).toContain("confirm_large_report: true");
    const after = await sql(async (c) => Number((await c.query("SELECT count(*) AS n FROM sales_reports WHERE org_id = $1", [user.orgId])).rows[0].n));
    expect(after).toBe(before);
  });

  it("cancel_sales_report terminates a running fallback run", async () => {
    const reply = await callTool(user.token, "generate_sales_report", { ...LONG, confirm_large_report: true });
    const runId = reply.result.structuredContent.run_id;
    const cancelled = await callConfirmed(user.token, "cancel_sales_report", { run_id: runId });
    expect(cancelled.result.isError, text(cancelled)).toBeFalsy();
    expect(cancelled.result.structuredContent).toMatchObject({ cancelled: true, status: "cancelled" });
    expect((await (await env.REPORT_WORKFLOW.get(runId)).status()).status).toBe("terminated");
    const again = await callConfirmed(user.token, "cancel_sales_report", { run_id: runId });
    expect(again.result.structuredContent).toMatchObject({ cancelled: false, status: "cancelled" });
  });

  // Found in ChatGPT: a short report finished between generate and cancel. The
  // cancel used to terminate the waiting run anyway, say "cancelled: true",
  // and the status tool then showed it as failed.
  it("cancel_sales_report leaves a run that already finished alone, and a stopped engine reads as cancelled, not failed", async () => {
    const reply = await callTool(user.token, "generate_sales_report", { year: 2026 });
    const runId = reply.result.structuredContent.run_id;
    let status = "";
    for (let i = 0; i < 80 && status !== "awaiting_approval"; i++) {
      status = (await callTool(user.token, "get_report_status", { run_id: runId })).result.structuredContent.runs[0].status;
      if (status !== "awaiting_approval") await new Promise((r) => setTimeout(r, 250));
    }
    expect(status).toBe("awaiting_approval");

    const cancel = await callConfirmed(user.token, "cancel_sales_report", { run_id: runId });
    expect(cancel.result.structuredContent).toMatchObject({ cancelled: false, status: "awaiting_approval" });
    expect((await (await env.REPORT_WORKFLOW.get(runId)).status()).status).not.toBe("terminated");
    expect((await runRow(user.orgId, runId)).status).toBe("awaiting_approval");

    // If the engine is stopped anyway (as the old cancel did), the run must say cancelled, never failed.
    await (await env.REPORT_WORKFLOW.get(runId)).terminate();
    const after = await callTool(user.token, "get_report_status", { run_id: runId });
    expect(after.result.structuredContent.runs[0]).toMatchObject({ status: "cancelled", error: null });
  });

  it("refuses bad ranges with a plain reason", async () => {
    const tooLong = await callTool(user.token, "generate_sales_report", { from_month: "2023-01", to_month: "2026-02" });
    expect(text(tooLong)).toContain("at most 36");
    const future = await callTool(user.token, "generate_sales_report", { from_month: "2026-01", to_month: "2099-01" });
    expect(text(future)).toContain("is in the future");
    const both = await callTool(user.token, "generate_sales_report", { year: 2026, from_month: "2026-01" });
    expect(text(both)).toContain("not both");
  });
});
