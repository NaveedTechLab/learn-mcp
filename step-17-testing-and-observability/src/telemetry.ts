import * as workers from "cloudflare:workers";
import { DatabaseUnavailableError } from "./db";
import { TenantPlacementError } from "./tenant-databases";

// ---------------------------------------------------------------------------
// Step 17: OBSERVABILITY. Two things, both OpenTelemetry-shaped and both read
// in the Cloudflare dashboard (OBSERVABILITY.md says where):
//
//   1. SPANS (Workers traces). Cloudflare traces fetch, KV, D1, Durable
//      Objects, queue sends and the handlers by itself. It does NOT trace a
//      Hyperdrive/Postgres connection or a Workflow call, so we add custom
//      spans for those, and one span per MCP tool call, with OpenTelemetry
//      attribute names (db.system.name, messaging.destination.name, ...).
//   2. STRUCTURED LOGS (Workers Logs). One JSON line per event, company
//      first, via tenantLog() in src/tenant.ts. Never arguments, results,
//      tokens, emails or names: ids, names of things, counts and durations.
//
// Not the MCP Logging feature (notifications/message): the 2026-07-28 spec
// deprecated it. Logs go to Cloudflare, never to the client.
// ---------------------------------------------------------------------------

/** What a span attribute may hold (the Workers runtime has no arrays here, so join them). */
export type SpanAttributes = Record<string, string | number | boolean | undefined>;

/** The bit of Cloudflare's Span this module uses. */
interface SpanLike {
  setAttribute(key: string, value: string | number | boolean): unknown;
  setStatus(status: { code: "ok" | "error" | "unset"; message?: string }): unknown;
  recordException(exception: { name: string; message: string }): void;
  spanContext(): { traceId: string; spanId: string };
}

interface TracingLike {
  enterSpan<T>(name: string, callback: (span: SpanLike) => T): T;
  getActiveSpan(): SpanLike | undefined;
}

// Read through the module namespace, not `import { tracing }`: an older
// runtime (or the test runtime) without it then just runs the work untraced
// instead of failing to load the Worker.
function tracing(): TracingLike | undefined {
  const t = (workers as unknown as { tracing?: TracingLike }).tracing;
  return typeof t?.enterSpan === "function" ? t : undefined;
}

/**
 * Runs `work` inside a custom span named `name`. The span ends when the
 * promise settles (enterSpan does that), is marked as an error with the
 * error's TYPE if it throws, and nests under whatever span is active, so a
 * tool call's database, queue and Workflow spans show up as its children.
 */
export async function withSpan<T>(name: string, attributes: SpanAttributes, work: () => Promise<T>): Promise<T> {
  const t = tracing();
  if (!t) return work();
  return t.enterSpan(name, async (span) => {
    for (const [key, value] of Object.entries(attributes)) if (value !== undefined) span.setAttribute(key, value);
    try {
      const result = await work();
      span.setStatus({ code: "ok" });
      return result;
    } catch (error) {
      const type = errorType(error);
      span.setAttribute("error.type", type);
      // The error's class and a short message, never a stack with data in it.
      span.recordException({ name: type, message: shortMessage(error) });
      span.setStatus({ code: "error", message: type });
      throw error;
    }
  });
}

/** Adds attributes to the span that is active now (for example a tool call's outcome). */
export function annotateSpan(attributes: SpanAttributes): void {
  const span = tracing()?.getActiveSpan();
  if (!span) return;
  for (const [key, value] of Object.entries(attributes)) if (value !== undefined) span.setAttribute(key, value);
}

/** The trace id of the active span, so a log line can be matched to its trace. Empty if untraced. */
export function currentTraceId(): string {
  try {
    return tracing()?.getActiveSpan()?.spanContext().traceId ?? "";
  } catch {
    return "";
  }
}

/**
 * A short, FIXED name for what went wrong, safe to log and to count:
 * "database_unavailable", "tenant_placement", "validation", "timeout",
 * "rate_limited" or "internal". Never the message itself, which could hold
 * data from the request.
 */
export function errorType(error: unknown): string {
  if (error instanceof DatabaseUnavailableError) return "database_unavailable";
  if (error instanceof TenantPlacementError) return "tenant_placement";
  const name = error instanceof Error ? error.name : "";
  if (name === "ZodError" || name === "$ZodError") return "validation";
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  if (error instanceof Error && /rate.?limit/i.test(error.message)) return "rate_limited";
  return "internal";
}

/** The first line of an error's message, at most 120 characters, for span exceptions only. */
function shortMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split("\n")[0].slice(0, 120);
}
