import { CLIENT_CAPABILITIES_META_KEY, type CallToolResult, type McpServer, ProtocolError, ProtocolErrorCode, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Period, periodLabel, REPORT_PAGE_SIZE, type ReportRunRow } from "./reports";

// ---------------------------------------------------------------------------
// The MCP Tasks extension (io.modelcontextprotocol/tasks, 2026-07-28), step 14.
//
// A task is the standard MCP face of work that outlives one request. Here
// every task IS one run of the step 13 report Workflow:
//
//   generate_sales_report  -> records the run, starts the Workflow instance,
//                             answers AT ONCE with a task handle whose taskId
//                             is the run_id (= the Workflow instance id)
//   tasks/get              -> reads that run's row in Neon (as the caller's
//                             company, under row-level security) and the
//                             engine's status, and maps them to a task status
//   tasks/update           -> answers the task's input_required (the size
//                             question of a long report) by sending the
//                             Workflow its confirmation event
//   tasks/cancel           -> marks the run cancelled (only if still
//                             unfinished), then terminates its Workflow instance
//
// Nothing about a task lives in this Worker's memory: any copy of the Worker
// can answer for any task, because the task IS the row and the instance
// (book lesson 17.4). And every task request is checked against the caller's
// verified company AND user: a task id from another company, or from a
// colleague, is answered exactly like an id that never existed.
//
// The SDK (@modelcontextprotocol/server 2.4.0) carries only the older
// 2025-11-25 task types, so the three methods are registered here with
// their own Zod schemas, the way the SDK's own Skills extension registers
// skills/list (setRequestHandler with a params schema).
// ---------------------------------------------------------------------------

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
/** How often a client should poll tasks/get. */
export const POLL_INTERVAL_MS = 3000;
/** The key of the size question in inputRequests. One question per task, never reused. */
export const CONFIRM_KEY = "confirm_report_size";

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

/** The task fields every task result carries. */
export interface Task {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  /** null = kept with no expiry (the run's row is kept, like every report). */
  ttlMs: number | null;
  pollIntervalMs?: number;
}

/** tasks/get's answer: the task, plus what its status needs. */
export type DetailedTask = Task & {
  inputRequests?: Record<string, { method: "elicitation/create"; params: Record<string, unknown> }>;
  result?: CallToolResult;
  error?: { code: number; message: string };
};

/**
 * Did the client that sent THIS request say it supports tasks? On the
 * 2026-07-28 protocol a client declares its capabilities on every request
 * (in _meta), not once per connection. A server must never answer with a
 * task to a client that did not declare the extension.
 */
export function clientSupportsTasks(extra: ServerContext): boolean {
  // The SDK types the envelope as an empty object, so read it as a plain record.
  const envelope = (extra.mcpReq.envelope ?? {}) as Record<string, unknown>;
  const caps = envelope[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  return caps?.extensions?.[TASKS_EXTENSION_ID] !== undefined;
}

/** How many pages of orders a period of n orders is (at least 1). */
export function pagesFor(orders: number | null): number | null {
  return orders === null ? null : Math.max(1, Math.ceil(orders / REPORT_PAGE_SIZE));
}

const periodOfRow = (r: ReportRunRow): Period => ({ start: r.period_start, months: r.months });

/** Progress in words, from the run's real stage: what tasks/get shows while it works. */
export function progressMessage(r: ReportRunRow): string {
  const label = periodLabel(periodOfRow(r));
  const pages = pagesFor(r.orders_in_period);
  if (r.stage === "reading orders" && pages) return `Reading orders: page ${r.pages_read} of ${pages} (${r.orders_in_period} orders, ${label}).`;
  if (r.stage === "counting orders") return `Counted ${r.orders_in_period ?? 0} orders in ${label}; reading them next.`;
  if (r.stage === "confirmed") return `Confirmed. Reading the ${r.orders_in_period ?? 0} orders of ${label} next.`;
  return `Starting the report for ${label}.`;
}

/** The size question of a long report, as a standard form elicitation. */
export function confirmationRequest(r: ReportRunRow): NonNullable<DetailedTask["inputRequests"]> {
  const pages = pagesFor(r.orders_in_period) ?? 1;
  return {
    [CONFIRM_KEY]: {
      method: "elicitation/create",
      params: {
        mode: "form",
        message:
          `This sales report covers ${periodLabel(periodOfRow(r))}: ${r.orders_in_period ?? 0} orders, about ${pages} page(s) to read. ` +
          `Reports of more than 12 months take longer and read more of the company's data. Build it?`,
        requestedSchema: {
          type: "object",
          properties: {
            confirm: { type: "boolean", title: "Build this report", description: "Yes to build it now; no to cancel it." },
          },
          required: ["confirm"],
        },
      },
    },
  };
}

/** The engine's own view of a run (from the Workflow binding). */
export type EngineStatus = { status: string; error: string | null } | null;

/**
 * Maps a run (its row, and the engine's status while it is unfinished) to
 * the task the client sees. The report is the task's result as soon as it
 * is saved: an admin can still publish it later with approve_report.
 */
export function taskFor(r: ReportRunRow, engine: EngineStatus, resultOf: (r: ReportRunRow) => CallToolResult): DetailedTask {
  const base: Task = { taskId: r.run_id, status: "working", createdAt: r.started_at, lastUpdatedAt: r.updated_at, ttlMs: null, pollIntervalMs: POLL_INTERVAL_MS };
  const unfinished = r.status === "running" || r.status === "awaiting_confirmation";
  // The engine knows first when a run broke: its failing step never wrote.
  if (unfinished && engine?.status === "errored") {
    return { ...base, status: "failed", statusMessage: "The report job stopped after its retries.", error: { code: ProtocolErrorCode.InternalError, message: `The report run stopped while ${r.stage}: a step kept failing. Nothing was saved. Start a new report.` } };
  }
  if (unfinished && engine?.status === "terminated") return { ...base, status: "cancelled", statusMessage: "The report run was stopped." };
  switch (r.status) {
    case "running":
      return { ...base, status: "working", statusMessage: progressMessage(r) };
    case "awaiting_confirmation":
      return { ...base, status: "input_required", statusMessage: "Waiting for you to confirm the size of the report.", inputRequests: confirmationRequest(r) };
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: r.cancelled_reason ?? "Cancelled." };
    case "failed":
      return { ...base, status: "failed", statusMessage: "The report job could not be started.", error: { code: ProtocolErrorCode.InternalError, message: "The report job could not be started. Nothing was built. Start a new report." } };
    default:
      // awaiting_approval, published, expired: the report exists. refused: the
      // run ended with a business reason; per the extension that is still a
      // completed task, with an isError tool result saying why.
      return { ...base, status: "completed", statusMessage: r.status === "refused" ? "The report was refused." : "The report is ready.", result: resultOf(r) };
  }
}

/** What the task methods need, bound to ONE verified caller (company and user) by the factory. */
export interface TaskDeps {
  /** The caller's own run by id (this company, started by this user), or null. */
  findOwn: (runId: string) => Promise<ReportRunRow | null>;
  engineStatus: (runId: string) => Promise<EngineStatus>;
  /** The finished run as the CallToolResult generate_sales_report would give. */
  resultOf: (r: ReportRunRow) => CallToolResult;
  /** Sends the run the starter's answer to the size question (the caller's envelope is added by the caller of this). */
  sendConfirmation: (runId: string, confirmed: boolean) => Promise<void>;
  /** Marks the run cancelled if still unfinished, then terminates its instance. False if it had already ended. */
  cancel: (runId: string, reason: string) => Promise<boolean>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const taskIdParams = z.object({ taskId: z.string().max(200) });
// inputResponses is NOT in the parsed params: on 2026-07-28 the SDK lifts it
// out of every request's params into ctx.mcpReq.inputResponses (the same
// place a retried tools/call finds it), keeping only bare answers.
const updateParams = z.object({ taskId: z.string().max(200) });
// The answer to a form elicitation (the same shape as elicitation/create's result).
const elicitAnswer = z.object({ action: z.enum(["accept", "decline", "cancel"]), content: z.object({ confirm: z.boolean().optional() }).loose().optional() });

/**
 * The one answer for "no such task", whatever the reason: not a uuid, never
 * existed, another company's, a colleague's. It reveals nothing.
 */
const notFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found");

/** Registers tasks/get, tasks/update and tasks/cancel, and declares the extension in server/discover. */
export function registerTasks(server: McpServer, deps: TaskDeps): void {
  const low = server.server;

  const own = async (taskId: string): Promise<ReportRunRow> => {
    if (!UUID.test(taskId)) throw notFound();
    const run = await deps.findOwn(taskId);
    if (!run) throw notFound();
    return run;
  };
  const engineFor = (r: ReportRunRow) => (r.status === "running" || r.status === "awaiting_confirmation" ? deps.engineStatus(r.run_id) : Promise.resolve(null));

  low.setRequestHandler("tasks/get", { params: taskIdParams }, async ({ taskId }) => {
    const run = await own(taskId);
    return { ...taskFor(run, await engineFor(run), deps.resultOf) };
  });

  low.setRequestHandler("tasks/update", { params: updateParams }, async ({ taskId }, extra) => {
    const run = await own(taskId);
    const inputResponses = (extra.mcpReq.inputResponses ?? {}) as Record<string, unknown>;
    // Keys we never asked, or a question already answered, are ignored (the
    // extension says so): the answer is only sent while the run waits for it.
    const answer = elicitAnswer.safeParse(inputResponses[CONFIRM_KEY]);
    if (run.status === "awaiting_confirmation" && answer.success) {
      const confirmed = answer.data.action === "accept" && answer.data.content?.confirm === true;
      await deps.sendConfirmation(run.run_id, confirmed);
    }
    return {};
  });

  low.setRequestHandler("tasks/cancel", { params: taskIdParams }, async ({ taskId }) => {
    const run = await own(taskId);
    // Cancelling a finished task changes nothing (its status is final).
    if (run.status === "running" || run.status === "awaiting_confirmation") await deps.cancel(run.run_id, "Cancelled by the person who started it.");
    return {};
  });

  low.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });
}
