import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import type { Role } from "./auth-options";
import type { TenantClient, TenantOptions } from "./db";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  type ApprovalPayload,
  approvalPayloadSchema,
  askConfirmation,
  buildReport,
  cancelRun,
  CONFIRMATION_EVENT,
  CONFIRMATION_TIMEOUT,
  type ConfirmationPayload,
  confirmationPayloadSchema,
  countOrders,
  findRun,
  finishRun,
  markConfirmed,
  MAX_REPORT_PAGES,
  periodOf,
  type PageSums,
  readReportPage,
  type ReportParams,
  reportParamsSchema,
  type ReportStatus,
  saveReport,
} from "./reports";
import { reportDeps } from "./report-deps";
import { recheckEnvelope, type TenantEnvelope } from "./tenant";

// ---------------------------------------------------------------------------
// The generate_sales_report Workflow (step 13): a DURABLE job.
//
// Each step.do() is a named unit of work whose RESULT the Workflow engine
// saves. If the Worker crashes or is redeployed, the run starts again from
// the top of run(), but every step that already finished returns its saved
// result at once instead of running again. So:
//   - everything that touches Neon or D1 is inside a step (code outside steps
//     may run again on every replay, book lesson 17.4);
//   - every step is safe to run twice (a step that fails is RETRIED), see the
//     comment on each one;
//   - nothing is kept in memory between steps except what steps returned.
//
// The steps, in order:
//   1. check starter            the envelope's user is still a member, and the
//                               run's row is in THIS company, started by them
//      count orders             (step 14) how many orders the period has, for
//                               progress ("page 2 of 3") and the size question
//      wait for confirmation    (step 14, a long report started as a task)
//                               step.waitForEvent: the task's input_required,
//                               answered through tasks/update; then
//      check confirmation       the answer must come from the starter, who must
//                               STILL be a member, else the run is cancelled
//   2. read orders page N       one page of the year's orders -> partial sums
//      pause after page N       step.sleep: a short breather for Neon
//   3. compute totals           add the pages' sums into one report (pure)
//   4. save report              re-check the starter, then save the report
//   5. wait for approval        step.waitForEvent: no CPU while it waits
//   6. publish report           re-check approver (admin) and starter (member)
//                               in D1, then publish, or refuse with a reason
//
// The run never trusts its params blindly: they carry the tenant envelope
// set by start_sales_report from the verified token, and the run re-checks
// it against D1 right before each consequential write (AGENTS.md, authority
// at run time). Every query goes through the tenant router, so a dedicated
// company's report is read from and written to its own database.
// ---------------------------------------------------------------------------

/** What the run needs from the outside world. Real ones in src/report-deps.ts. */
export interface ReportDeps {
  /** The user's CURRENT role in the company (D1), or null if not a member. */
  roleOf: (userId: string, orgId: string) => Promise<Role | null>;
  /** The tenant router: a db() for this company, on its own database. */
  dbFor: (orgId: string) => Promise<<T>(work: (client: TenantClient) => Promise<T>, options?: TenantOptions) => Promise<T>>;
  log: (envelope: TenantEnvelope, event: string, fields?: Record<string, string | number | boolean>) => void;
  /**
   * Step 20: why the company's plan no longer allows this run (it was
   * cancelled or downgraded after `startedAt`), or null. Optional.
   */
  planStop?: (orgId: string, startedAt: number) => Promise<string | null>;
}

/** What the run ends with (the instance's output). */
export type ReportOutcome = { status: Exclude<ReportStatus, "running" | "awaiting_confirmation" | "awaiting_approval" | "failed">; reason?: string; pages?: number };

// Database steps: 3 retries, 5 s then 10 s then 20 s, each try at most a minute.
// A step that still fails ends the run as errored, and get_report_status says
// which stage it reached and what to do next.
const DB_STEP: WorkflowStepConfig = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" };

export async function runSalesReport(params: ReportParams, runId: string, step: WorkflowStep, deps: ReportDeps, startedAt?: number): Promise<ReportOutcome> {
  const { envelope, year } = params;
  const period = periodOf(params);
  const orgId = envelope.orgId;
  const db = async <T>(work: (client: TenantClient) => Promise<T>, options?: TenantOptions) => (await deps.dbFor(orgId))(work, options);

  /** Ends the run as refused, with a reason the status tool shows. Idempotent: the status moves once. */
  const refuse = async (reason: string, write = true): Promise<ReportOutcome> => {
    if (write) await step.do("refuse report", DB_STEP, () => db((c) => finishRun(c, orgId, runId, { status: "refused", reason })));
    deps.log(envelope, "report_refused", { run_id: runId, reason });
    return { status: "refused", reason };
  };

  // 1. Is the starter still a member, and is this run really theirs in this
  // company? A run whose params name another company finds no row there, so
  // it ends without writing anything anywhere.
  // Idempotent: it only reads.
  const start = await step.do("check starter", DB_STEP, async () => {
    const check = await recheckEnvelope(envelope, deps.roleOf, "member");
    if (!check.ok) return { ok: false as const, reason: check.reason, ownRun: true };
    // Step 20: the company's plan must still be the one this run started on.
    const stop = deps.planStop && startedAt !== undefined ? await deps.planStop(orgId, startedAt) : null;
    if (stop) return { ok: false as const, reason: stop, ownRun: true };
    const run = await db((c) => findRun(c, orgId, runId, envelope.userId), { readOnly: true });
    if (!run) return { ok: false as const, reason: "This run is not one of the company's report runs started by this user.", ownRun: false };
    return { ok: true as const, reason: "", ownRun: true };
  });
  // No row of ours to mark: write nothing.
  if (!start.ok) return refuse(start.reason, start.ownRun);

  /** Ends the run as cancelled (step 14), with a reason tasks/get shows. Idempotent. */
  const cancel = async (name: string, reason: string): Promise<ReportOutcome> => {
    await step.do(name, DB_STEP, () => db((c) => cancelRun(c, orgId, runId, reason)));
    deps.log(envelope, "report_cancelled", { run_id: runId, reason });
    return { status: "cancelled", reason };
  };

  // Step 14: count the period's orders first, so progress can say "page 2 of
  // 3" and the size question can state the size. Idempotent: same count.
  const orders = await step.do("count orders", DB_STEP, () => db((c) => countOrders(c, orgId, runId, period)));

  // Step 14: a long report started as a task waits for its starter to confirm
  // the size. The row's status awaiting_confirmation is what tasks/get shows
  // as input_required, with the elicitation form; tasks/update sends the
  // answer as an event. The instance sleeps meanwhile (no CPU, no cost).
  if (params.confirmFirst) {
    await step.do("ask for confirmation", DB_STEP, () => db((c) => askConfirmation(c, orgId, runId)));
    let answer: ConfirmationPayload;
    try {
      const event = await step.waitForEvent<ConfirmationPayload>("wait for confirmation", { type: CONFIRMATION_EVENT, timeout: CONFIRMATION_TIMEOUT });
      const parsed = confirmationPayloadSchema.safeParse(event.payload);
      if (!parsed.success) return cancel("cancel: bad answer", "The answer to the size question was not in the expected shape.");
      answer = parsed.data;
    } catch {
      return cancel("cancel: no answer", `Nobody confirmed the report within ${CONFIRMATION_TIMEOUT}, so it was not built.`);
    }
    // The answer must come from the person who started the report, in this
    // company, and that person must STILL be a member right now: they may
    // have been removed while the task waited (AGENTS.md, authority at run
    // time). Read-only, so safe to retry.
    const check = await step.do("check confirmation", DB_STEP, async () => {
      const r = answer.responder;
      if (r.orgId !== orgId || r.userId !== envelope.userId) return { ok: false as const, reason: "The answer did not come from the person who started the report." };
      const starter = await recheckEnvelope(envelope, deps.roleOf, "member");
      if (!starter.ok) return { ok: false as const, reason: `The person who started the report is no longer a member of the company, so it was cancelled. ${starter.reason}` };
      return { ok: true as const, reason: "" };
    });
    if (!check.ok) return cancel("cancel: not allowed", check.reason);
    if (!answer.confirmed) return cancel("cancel: declined", "You chose not to build this report.");
    await step.do("mark confirmed", DB_STEP, () => db((c) => markConfirmed(c, orgId, runId, envelope.userId)));
    deps.log(envelope, "report_confirmed", { run_id: runId, orders });
  }

  // 2. Read the year's orders a page at a time. Each page is its own step, so
  // a crash on page 3 resumes at page 3 with pages 1 and 2 already saved.
  // Idempotent: keyset paging reads the same page every time, and the progress
  // write only raises pages_read.
  const sums: PageSums[] = [];
  let cursor = 0;
  let pages = 0;
  for (let page = 1; ; page++) {
    if (page > MAX_REPORT_PAGES) throw new Error(`More than ${MAX_REPORT_PAGES} pages of orders in one year; the report is limited to ${MAX_REPORT_PAGES} pages.`);
    const result = await step.do(`read orders page ${page}`, DB_STEP, () => db((c) => readReportPage(c, orgId, runId, period, page, cursor)));
    sums.push(result.partial);
    pages = page;
    if (result.nextCursor === null) break;
    cursor = result.nextCursor;
    // A paused instance uses no CPU. A short pause between pages spreads the
    // reads out, so a big report never bursts connections to Neon.
    await step.sleep(`pause after page ${page}`, "1 second");
  }

  // 3. Add the pages up. Pure and deterministic: same pages, same report.
  const report = await step.do("compute totals", async () => buildReport(year, sums, period));

  // 4. Save it, right after re-checking that the starter may still have it.
  // Idempotent: the same JSON overwrites the same row (saveReport).
  const saved = await step.do("save report", DB_STEP, async () => {
    const check = await recheckEnvelope(envelope, deps.roleOf, "member");
    if (!check.ok) return { ok: false as const, reason: check.reason };
    // Step 20: a cancellation while the report was being built stops it here.
    const stop = deps.planStop && startedAt !== undefined ? await deps.planStop(orgId, startedAt) : null;
    if (stop) return { ok: false as const, reason: stop };
    await db((c) => saveReport(c, orgId, runId, report));
    return { ok: true as const, reason: "" };
  });
  if (!saved.ok) return refuse(`Not saved: the person who started the report lost access. ${saved.reason}`);
  deps.log(envelope, "report_saved", { run_id: runId, pages, orders: report.totals.orders });

  // 5. Wait for an admin's approval. The instance sleeps (no CPU, no cost)
  // until approve_report sends the event, or the timeout passes, which
  // throws, and the run ends as expired.
  let approval: ApprovalPayload;
  try {
    const event = await step.waitForEvent<ApprovalPayload>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
    const parsed = approvalPayloadSchema.safeParse(event.payload);
    if (!parsed.success) return refuse("The approval event was not in the expected shape.");
    approval = parsed.data;
  } catch {
    await step.do("expire report", DB_STEP, () => db((c) => finishRun(c, orgId, runId, { status: "expired" })));
    deps.log(envelope, "report_expired", { run_id: runId });
    return { status: "expired", pages };
  }

  // 6. Publish, right after re-checking BOTH people in D1: the approver must
  // still be an admin of THIS company, and the starter still a member. Days
  // may have passed since the approval was sent or the run started.
  // Idempotent: finishRun moves the status only once, so a retry after a
  // successful publish returns "published" again and never flips it.
  const outcome = await step.do("publish report", DB_STEP, async () => {
    const approver = approval.approver;
    let reason = "";
    if (approver.orgId !== orgId) {
      reason = "The approval came from another company.";
    } else {
      const approverCheck = await recheckEnvelope(approver, deps.roleOf, "admin");
      const starterCheck = await recheckEnvelope(envelope, deps.roleOf, "member");
      if (!approverCheck.ok) reason = `The approver is no longer an admin of the company. ${approverCheck.reason}`;
      else if (!starterCheck.ok) reason = `The person who started the report is no longer a member of the company. ${starterCheck.reason}`;
    }
    const status = await db((c) =>
      finishRun(c, orgId, runId, reason ? { status: "refused", reason } : { status: "published", approvedBy: approver.userId }),
    );
    return { status, reason };
  });
  if (outcome.status === "refused") {
    deps.log(envelope, "report_refused", { run_id: runId, reason: outcome.reason });
    return { status: "refused", reason: outcome.reason, pages };
  }
  deps.log(envelope, "report_published", { run_id: runId, approved_by: approval.approver.userId });
  return { status: outcome.status === "published" ? "published" : "expired", pages };
}

/**
 * The class Cloudflare runs (wrangler.jsonc: workflows). Exported by the
 * Worker from src/index.ts, with the real deps (D1, the tenant router, logs).
 */
export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutcome> {
    // Check the params' shape first: a run created with anything else ends at once.
    const params = reportParamsSchema.parse(event.payload);
    // event.timestamp: when the run was created, for the step 20 plan check.
    return runSalesReport(params, event.instanceId, step, reportDeps, event.timestamp.getTime());
  }
}
