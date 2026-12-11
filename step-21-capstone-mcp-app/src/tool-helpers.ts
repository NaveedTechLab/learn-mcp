import { DatabaseUnavailableError } from "./db";
import { InventoryInputError } from "./inventory";
import type { RateCheck, UserState } from "./user-state";
import { WRITE_LIMIT } from "./user-state";
import { tenantLog, type TenantContext } from "./tenant";

// ---------------------------------------------------------------------------
// What every tool file shares: recoverable errors, the annotations, and the
// per-person write limit. A tool result with isError: true tells the model
// the call failed AND what to do next; a thrown exception tells it nothing.
// ---------------------------------------------------------------------------

export type TextResult = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };

export function toolError(message: string): TextResult & { isError: true } {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

export const DB_DOWN = "The inventory database could not be reached just now. Nothing was changed. Wait a moment and try the same call again.";
export const STATE_DOWN = "Your draft and usage store could not be reached just now. Nothing was changed. Wait a moment and try the same call again.";
export const DIRECTORY_DOWN = "The company directory could not be reached just now. Nothing was changed. Wait a moment and try again.";

/** Managers are the company's admins (Better Auth's organization role "admin"); staff are members. */
export const MANAGER_ONLY = (what: string) =>
  toolError(`403 Forbidden: only managers (company admins) can ${what}, and you are staff in this company. Ask a manager.`);

/**
 * Runs database work and turns a failure into a clear, recoverable tool
 * error. Logs carry the error's code and message only, never rows or input
 * values (book lesson 19.10: no rows in logs).
 */
export async function safely<T>(work: () => Promise<T>, done: (value: T) => TextResult): Promise<TextResult> {
  try {
    return done(await work());
  } catch (error) {
    if (error instanceof InventoryInputError) return toolError(error.message);
    if (!(error instanceof DatabaseUnavailableError)) {
      const code = (error as { code?: string }).code ?? "no-code";
      console.error(`inventory query failed (${code}):`, (error as Error).message);
    }
    return toolError(DB_DOWN);
  }
}

// Annotations (book lesson 17.8): hints the client uses to decide what to confirm.
export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** Adds a record; calling twice adds twice. */
export const ADDS_DATA = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
/** Adds or moves a record forward once; a repeat changes nothing more (approve, receive, submit a draft). */
export const ADVANCES_ONCE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
/** Changes or ends existing data (a setting, a membership, a cancelled order): the client should confirm. */
export const CHANGES_DATA = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;
/** Changes only the user's own draft, not business data. */
export const CHANGES_DRAFT = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

export const RO = { readOnly: true } as const;

/**
 * The rate-limit error (step 11): what happened, WHEN to try again, and that
 * retrying sooner won't help, so the model waits instead of hammering.
 */
export function rateLimitMessage(retryAfterSeconds: number, retryAt: string): string {
  return `Rate limit reached: you have made ${WRITE_LIMIT} changes in the last minute, the most allowed per person. Nothing was changed by this call. Try again in ${retryAfterSeconds} second(s), after ${retryAt.slice(11, 19)} UTC; calling sooner will be refused the same way. Read-only tools (list, show, view) still work.`;
}

/**
 * The per-person write limit (step 11), checked FIRST in every tool that
 * changes something. Returns null when the call may go ahead, or the error.
 * The count lives in the user's Durable Object, so parallel calls from many
 * copies of the Worker share one exact count.
 */
export function writeLimiter(ctx: TenantContext, state: Pick<DurableObjectStub<UserState>, "checkWrite">) {
  return async function writeAllowed(): Promise<TextResult | null> {
    let check: RateCheck;
    try {
      check = await state.checkWrite();
    } catch (error) {
      console.error("rate limit check failed:", (error as Error).message);
      return toolError(STATE_DOWN);
    }
    if (check.allowed) return null;
    tenantLog(ctx, "rate_limited", { retry_after_s: check.retryAfterSeconds });
    return toolError(rateLimitMessage(check.retryAfterSeconds, check.retryAt));
  };
}

/** A few rows as plain text lines, so a client that ignores structuredContent still sees the answer. */
export function linesOrNone(lines: string[], none: string): string {
  return lines.length ? lines.join("\n") : none;
}
