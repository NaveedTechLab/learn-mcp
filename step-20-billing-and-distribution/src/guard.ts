import {
  acceptedContent,
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  type InputRequiredResult,
  isInputRequiredResult,
  type McpServer,
  type RequestStateCodec,
  requireScopes,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant";
import { annotateSpan, errorType, withSpan } from "./telemetry";
import { DATA_NOTE } from "./untrusted";
import { CONFIRM_SHARE, costOf } from "./billing";
import type { UsageCheck } from "./usage-meter";

// ---------------------------------------------------------------------------
// Step 16: ONE guard around every tool (book lessons 18.7 and 20.5, field
// guide F8). It wraps server.registerTool BEFORE the tools are registered, so
// no tool can be added without it, and it does four things, in this order:
//
//   1. SCOPE: every tool needs an OAuth scope in the token. Read-only tools
//      need stockroom:read, every other tool stockroom:write. The SDK's
//      requireScopes() checks the token's scope claim and, if it is missing,
//      answers 403 with an insufficient_scope challenge (the client can step
//      up). It checks the TOKEN only: what this person may do in this
//      company (admin or member) is still read from D1 on every request
//      (src/tenant.ts) and checked inside each tool.
//   2. CONFIRMATION: the tools in CONFIRMATIONS delete, replace or can't be
//      undone, so they run only after the USER confirms (below).
//   3. UNTRUSTED OUTPUT: results that carry outsider-written text get
//      DATA_NOTE (src/untrusted.ts).
//   4. AUDIT: one audit record per call (who, which tool, when, outcome,
//      how long), never arguments, secrets or personal data.
//   5. (Step 17) TRACE: each call runs inside its own span, "tools/call
//      <tool>", so its database, queue and Workflow spans nest under it, and
//      the audit entry carries a fixed error TYPE for the structured log.
//   6. (Step 20) PLAN AND USAGE: before the tool runs, the company's plan is
//      read and the call's units are counted in the company's CompanyUsage
//      Durable Object. Over the limit, the tool does not run: the user gets
//      a clear message (and, for an admin, an upgrade link that opens Stripe
//      outside the chat). A call that uses a large share of the month's
//      units (a year-long report) is confirmed first, stating that share.
// ---------------------------------------------------------------------------

export const SCOPES = { read: "stockroom:read", write: "stockroom:write" } as const;

/** Every scope the authorization server offers (src/auth-options.ts) and a client should ask for. */
export const ALL_SCOPES = ["openid", "profile", "email", "offline_access", SCOPES.read, SCOPES.write] as const;

/** How long a confirmation stays valid. Short: the user is answering right now. */
export const CONFIRM_TTL_SECONDS = 300;

// ---------------------------------------------------------------------------
// Which tools need a confirmation, what the user is told, and what they type.
// ---------------------------------------------------------------------------

type Args = Record<string, unknown>;

export interface ConfirmSpec {
  /** Admin-only tools: a member's call is refused by the tool (403) without asking anyone. */
  adminOnly: boolean;
  /** Exactly what will happen, in words the user can check. */
  what: (args: Args) => string;
  /** What the user types to confirm (compared without letter case). */
  word: (args: Args) => string;
}

const list = (value: unknown) => (Array.isArray(value) ? value.length : 0);
const rows = (csv: unknown) => (typeof csv === "string" ? Math.max(0, csv.trim().split(/\r?\n/).length - 1) : 0);

export const CONFIRMATIONS: Record<string, ConfirmSpec> = {
  clear_draft: {
    adminOnly: false,
    what: () => "Delete your whole draft order. Nothing is recorded, and the draft can't be brought back.",
    word: () => "CLEAR",
  },
  update_company_settings: {
    adminOnly: true,
    what: (a) =>
      `Change this company's settings to: ${Object.entries(a)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k} = ${String(v)}`)
        .join(", ")}. Every user of the company sees the new values at once.`,
    word: () => "CHANGE",
  },
  update_company_playbook: {
    adminOnly: true,
    what: (a) => `Replace the company's whole sales playbook (targets, product terms and ${list(a.sign_off_steps)} sign-off steps). The old playbook is overwritten and can't be restored.`,
    word: () => "REPLACE",
  },
  add_policy_document: {
    adminOnly: true,
    what: (a) => `Store the policy document ${String(a.document_id)}, REPLACING any earlier version with that name (its old rules are deleted).`,
    word: (a) => String(a.document_id ?? "").trim().toLowerCase(),
  },
  remove_member: {
    adminOnly: true,
    what: (a) => `Remove ${String(a.email)} from this company. They lose access to its data on their next request; only a new invitation brings them back.`,
    word: (a) => String(a.email ?? "").trim().toLowerCase(),
  },
  cancel_sales_report: {
    adminOnly: false,
    what: (a) => `Stop the sales report run ${String(a.run_id)}. Its background job is terminated and nothing it built is kept.`,
    word: () => "CANCEL",
  },
  bulk_import_orders: {
    adminOnly: true,
    what: (a) => `Import ${rows(a.csv)} order row(s) from the CSV into the company's sales data. Imported orders can't be deleted afterwards.`,
    word: () => "IMPORT",
  },
};

/** The two extra arguments of a confirmed tool, used only by clients WITHOUT elicitation. */
const CONFIRM_FIELDS = {
  confirmation_token: z
    .string()
    .max(2000)
    .optional()
    .describe("Only for the second call, in clients without elicitation: the confirmation_token the first call returned. Never invent one."),
  confirm_text: z
    .string()
    .max(320)
    .optional()
    .describe("Only with confirmation_token: exactly what the USER typed to confirm. Never type it for them."),
};

/** What the sealed state (and the fallback token) carries. Signed, NOT secret: no personal data in it. */
export interface ConfirmState {
  /** The tool this confirmation is for. */
  tool: string;
  /** SHA-256 of the tool's arguments (canonical JSON, without the two confirmation fields). */
  args: string;
  /** One-time id: a confirmation works once (UserState remembers used ones). */
  nonce: string;
}

/**
 * What the codec binds every confirmation to, besides its own payload. The
 * codec stores only an HMAC tag of this string, never the string itself.
 * With the tool and argument digest in the signed payload, a confirmation is
 * bound to: company + user + AI app (here) and tool + arguments + expiry +
 * one use (the payload, the codec's exp and UserState).
 */
export function bindValue(ctx: Pick<TenantContext, "orgId" | "userId" | "clientId">): string {
  return ["tools/call", ctx.orgId, ctx.userId, ctx.clientId].join("\u0000");
}

/**
 * The codec for ONE request's context. HMAC-SHA256 with CONFIRM_STATE_KEY (a
 * Wrangler secret, never BETTER_AUTH_SECRET: one key per purpose), checked
 * in constant time, with an expiry. Created per request: the bind reads the
 * verified tenant context of THIS request, never anything the client sent.
 */
export function confirmationCodec(key: string, ctx: Pick<TenantContext, "orgId" | "userId" | "clientId">, ttlSeconds = CONFIRM_TTL_SECONDS): RequestStateCodec<ConfirmState> {
  return createRequestStateCodec<ConfirmState>({ key, ttlSeconds, bind: () => bindValue(ctx) });
}

/** Canonical JSON (keys sorted at every level), so the same arguments always give the same digest. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

export async function argsDigest(args: Args): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(canonical(args)));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return btoa(String.fromCharCode(...hash)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function withoutConfirmFields(args: Args): Args {
  const { confirmation_token: _token, confirm_text: _text, ...rest } = args;
  return rest;
}

/** True when the client says, on this request, that it can show an elicitation form. */
export function clientSupportsElicitation(extra: ServerContext): boolean {
  const envelope = (extra.mcpReq.envelope ?? {}) as Record<string, unknown>;
  const caps = envelope[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: unknown } | undefined;
  return caps?.elicitation !== undefined;
}

// ---------------------------------------------------------------------------
// The confirmation gate.
// ---------------------------------------------------------------------------

export type Outcome =
  | "ok"
  | "error"
  | "confirmation_requested"
  | "confirmation_declined"
  | "confirmation_refused"
  | "limit_reached";

type GateResult = { outcome: Outcome; result: CallToolResult | InputRequiredResult };

const refused = (why: string): GateResult => ({
  outcome: "confirmation_refused",
  result: { isError: true, content: [{ type: "text", text: `Confirmation refused: ${why} Nothing was changed.` }] },
});

/** Why a sealed state failed, from the codec's fixed reason codes. Never echoes the state. */
function reasonText(code: string): string {
  if (code === "expired") return "the confirmation has expired (they last 5 minutes). Ask the user again.";
  if (code === "bind") return "the confirmation was made for another person, company or app.";
  return "the confirmation token is not valid (it was changed or made up).";
}

interface GateDeps {
  codec: RequestStateCodec<ConfirmState>;
  /** Marks a confirmation as used; false if it was used before. (UserState, step 11's Durable Object.) */
  useOnce: (nonce: string, expiresAt: number) => Promise<boolean>;
}

const confirmSchema = (word: string) =>
  z.object({ confirm_text: z.string().max(320).describe(`Type ${word} to confirm. Anything else cancels.`) });

/**
 * Returns null when the call may run, or the result to send instead (a
 * request for confirmation, a refusal, or "you declined"). `args` still
 * holds the confirmation fields; the digest is taken without them.
 */
async function confirmGate(tool: string, spec: ConfirmSpec, args: Args, extra: ServerContext, deps: GateDeps): Promise<GateResult | null> {
  const plain = withoutConfirmFields(args);
  const digest = await argsDigest(plain);
  const word = spec.word(plain);
  const what = spec.what(plain);
  const matches = (typed: unknown) => typeof typed === "string" && typed.trim().toLowerCase() === word.toLowerCase();

  // Checks shared by both paths, once the state's MAC, binding and expiry passed.
  const accept = async (state: ConfirmState | undefined, typed: unknown): Promise<GateResult | null> => {
    if (!state || state.tool !== tool) return refused("this confirmation was made for another tool.");
    if (state.args !== digest) return refused("the arguments changed after the user confirmed. Ask the user to confirm the new values.");
    if (!matches(typed)) return refused(`the user did not type ${word}.`);
    if (!(await deps.useOnce(state.nonce, Date.now() + CONFIRM_TTL_SECONDS * 1000))) return refused("this confirmation was already used once. Ask the user again.");
    return null;
  };

  // A) The two-call fallback: the second call sends the token back.
  if (typeof args.confirmation_token === "string") {
    let state: ConfirmState;
    try {
      state = await deps.codec.verify(args.confirmation_token, extra);
    } catch (error) {
      return refused(reasonText((error as Error).message));
    }
    return accept(state, args.confirm_text);
  }

  // B) Multi round-trip: the retry carries the user's answer and our sealed
  //    state. The SDK has ALREADY verified the state (ServerOptions.requestState
  //    .verify = codec.verify) and refused the call if it was changed, expired
  //    or bound to someone else; here it arrives decoded.
  const responses = extra.mcpReq.inputResponses;
  if (responses && "confirm" in responses) {
    const state = extra.mcpReq.requestState<ConfirmState>();
    if (!state || typeof state !== "object") return refused("the answer came back without the server's sealed request state.");
    const raw = responses.confirm as { action?: string };
    // Declined or cancelled. isError, because the action did NOT happen (and
    // a tool's outputSchema describes only a result where it did).
    if (raw?.action !== "accept") return { outcome: "confirmation_declined", result: { isError: true, content: [{ type: "text", text: "The user did not confirm. Nothing was changed." }] } };
    const content = acceptedContent(responses, "confirm", confirmSchema(word));
    return accept(state, content?.confirm_text);
  }

  // First call: mint a one-time, sealed confirmation for exactly these arguments.
  const payload: ConfirmState = { tool, args: digest, nonce: crypto.randomUUID() };
  const sealed = await deps.codec.mint(payload, extra);
  const expiresAt = new Date(Date.now() + CONFIRM_TTL_SECONDS * 1000).toISOString();

  if (clientSupportsElicitation(extra)) {
    // Form mode: a plain question. Never a password, token or payment detail.
    return {
      outcome: "confirmation_requested",
      result: inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            mode: "form",
            message: `${what}\n\nTo go ahead, type ${word}. Anything else cancels. Nothing has changed yet.`,
            requestedSchema: confirmSchema(word),
          }),
        },
        requestState: sealed,
      }),
    };
  }

  // No elicitation in this client: answer with a summary and the sealed token.
  return {
    outcome: "confirmation_requested",
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text:
            `CONFIRMATION NEEDED. Nothing has changed yet. ${what}\n` +
            `Show this to the user and ask them to confirm by typing ${word}. Only if THEY type it, call ${tool} again with exactly the same arguments plus confirmation_token (below) and confirm_text set to what the user typed. ` +
            `The token works once, for this user and these arguments only, until ${expiresAt.slice(11, 19)} UTC.\nconfirmation_token: ${sealed}`,
        },
      ],
      structuredContent: { needs_confirmation: true, summary: what, confirm_word: word, confirmation_token: sealed, expires_at: expiresAt },
    },
  };
}

// ---------------------------------------------------------------------------
// The wrapper.
// ---------------------------------------------------------------------------

/** Tools whose results carry outsider-written text (names, rows, events, policies). */
const UNTRUSTED_OUTPUT = new Set([
  "answer_business_question",
  "list_orders",
  "get_order",
  "get_sales_summary",
  "view_draft",
  "add_to_draft",
  "find_products",
  "search_sales_policy",
  "list_company_members",
  "get_import_status",
  "get_report_status",
  "list_recent_events",
  "list_audit_log",
]);

export interface AuditEntry {
  tool: string;
  outcome: Outcome;
  durationMs: number;
  /**
   * Step 17: why it failed, as a fixed word (src/telemetry.ts errorType), or
   * "tool_error" for a result the tool itself marked isError (a refusal, a
   * not-found). Undefined when the outcome is not "error". Logged, not stored.
   */
  errorType?: string;
}

/** Step 20: the company's plan and usage, for THIS request's verified company. */
export interface BillingGuard {
  /** The plan's name and monthly units, read from Neon on this request. */
  plan: () => Promise<{ name: string; limit: number }>;
  /** Units used so far this month (no counting). */
  used: () => Promise<number>;
  /** Counts `units` in the company's Durable Object if they fit in `limit`. */
  consume: (units: number, limit: number) => Promise<UsageCheck>;
  /** The message for a call over the limit (with an upgrade link for admins, if listed with one). */
  limitMessage: (check: UsageCheck, planName: string, units: number) => Promise<string>;
}

export interface GuardDeps extends GateDeps {
  ctx: Pick<TenantContext, "role" | "orgId" | "tier">;
  /** Records one tool call. Never throws (a failed audit write is logged, not fatal). */
  audit: (entry: AuditEntry) => Promise<void>;
  /** Step 20: plan and usage limits. Left out, no tool is metered. */
  billing?: BillingGuard;
}

/** Step 20: tools that can use a large share of a plan, so they may need a cost confirmation. */
const COST_CONFIRM_TOOLS = new Set(["generate_sales_report", "start_sales_report"]);

/** The confirmation a costly call gets: it says how much of the month's units it uses. */
function costSpec(units: number, limit: number, used: number, planName: string): ConfirmSpec {
  const share = Math.round((100 * units) / limit);
  return {
    adminOnly: false,
    what: () => `This uses ${units} of your ${limit} monthly usage units on the ${planName} plan (${share}% of the month). ${used} are used so far this month.`,
    word: () => "SPEND",
  };
}

type ToolHandler = (...params: unknown[]) => unknown;
interface ToolConfig {
  inputSchema?: z.ZodObject;
  annotations?: { readOnlyHint?: boolean };
  [key: string]: unknown;
}

/** The scope a tool needs: reads need stockroom:read, anything else stockroom:write. */
export function scopeFor(config: Pick<ToolConfig, "annotations">): string {
  return config.annotations?.readOnlyHint === true ? SCOPES.read : SCOPES.write;
}

/**
 * Installs the guard on this request's server. Call it BEFORE any tool is
 * registered: it replaces server.registerTool (which registerAppTool also
 * calls), so every tool, including ones added later, goes through it.
 */
export function guardTools(server: McpServer, deps: GuardDeps): void {
  // registerTool has several typed overloads; the wrapper keeps the same
  // (name, config, handler) call and only adds to config and the handler.
  const original = server.registerTool.bind(server) as unknown as (name: string, config: ToolConfig, handler: ToolHandler) => unknown;
  const wrapped = (name: string, config: ToolConfig, handler: ToolHandler) => {
    const spec = CONFIRMATIONS[name];
    const confirmable = spec || COST_CONFIRM_TOOLS.has(name);
    const inputSchema = confirmable && config.inputSchema ? config.inputSchema.extend(CONFIRM_FIELDS) : config.inputSchema;
    return original(name, { ...config, inputSchema, scopeChallenge: requireScopes(scopeFor(config)) }, async (...params: unknown[]) => {
      // With an inputSchema the SDK calls handler(args, extra); without one, handler(extra).
      const extra = params[params.length - 1] as ServerContext;
      const args = (config.inputSchema ? params[0] : {}) as Args;
      const started = Date.now();
      let outcome: Outcome = "error";
      let failure: string | undefined;
      // Step 17: the tool call's own span (OpenTelemetry's MCP names). Ids and
      // names only: never the arguments or the result.
      const span = { "mcp.method.name": "tools/call", "gen_ai.tool.name": name, "tenant.org_id": deps.ctx.orgId, "tenant.tier": deps.ctx.tier, "enduser.role": deps.ctx.role };
      return withSpan(`tools/call ${name}`, span, async () => {
      try {
        if (spec && !(spec.adminOnly && deps.ctx.role !== "admin")) {
          const gate = await confirmGate(name, spec, args, extra, deps);
          if (gate) {
            outcome = gate.outcome;
            return gate.result;
          }
        }
        const plain = confirmable ? withoutConfirmFields(args) : args;
        // Step 20: the plan and usage check, on every metered call.
        const units = deps.billing ? costOf(name, plain) : 0;
        if (deps.billing && units > 0) {
          const billing = deps.billing;
          let plan: { name: string; limit: number };
          try {
            plan = await billing.plan();
          } catch (error) {
            failure = errorType(error);
            return { isError: true, content: [{ type: "text", text: "Your company's plan could not be checked just now, so nothing was run. Try again in a moment." }] };
          }
          if (!spec && COST_CONFIRM_TOOLS.has(name) && units >= plan.limit * CONFIRM_SHARE) {
            const used = await billing.used();
            if (used + units <= plan.limit) {
              const gate = await confirmGate(name, costSpec(units, plan.limit, used, plan.name), args, extra, deps);
              if (gate) {
                outcome = gate.outcome;
                return gate.result;
              }
            }
          }
          const check = await billing.consume(units, plan.limit);
          annotateSpan({ "billing.units": units, "billing.used": check.used, "billing.limit": check.limit });
          if (!check.allowed) {
            outcome = "limit_reached";
            const text = await billing.limitMessage(check, plan.name, units);
            return { isError: true, content: [{ type: "text", text }], structuredContent: { limit_reached: true, used: check.used, limit: check.limit, units, period: check.period } };
          }
        }
        const result = (await (config.inputSchema ? handler(plain, extra) : handler(extra))) as CallToolResult | InputRequiredResult;
        if (isInputRequiredResult(result)) {
          outcome = "confirmation_requested";
          return result;
        }
        outcome = result.isError ? "error" : "ok";
        if (result.isError) failure = "tool_error";
        if (!result.isError && UNTRUSTED_OUTPUT.has(name) && Array.isArray(result.content)) {
          return { ...result, content: [...result.content, { type: "text", text: DATA_NOTE }] };
        }
        return result;
      } catch (error) {
        failure = errorType(error);
        throw error;
      } finally {
        annotateSpan({ "mcp.tool.outcome": outcome, "error.type": failure });
        await deps.audit({ tool: name, outcome, durationMs: Date.now() - started, errorType: outcome === "error" ? failure : undefined });
      }
      });
    });
  };
  (server as unknown as { registerTool: typeof wrapped }).registerTool = wrapped;
}
