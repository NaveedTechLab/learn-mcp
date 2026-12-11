import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import {
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  type McpServer,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { BillingSetupError, type CompanyPlan, currentPeriod, PAID_PLANS, type PaidPlanId, periodResetsAt, type Plan } from "./billing";
import { argsDigest, type ConfirmState } from "./guard";
import type { TenantContext } from "./tenant";
import { tenantLog } from "./tenant";
import { WIDGET_URIS } from "./widgets";

// ---------------------------------------------------------------------------
// Step 20: the two billing tools.
//   get_my_plan   plan, usage and limits, with a small widget. No checkout in
//                 it: an admin gets an upgrade LINK that opens Stripe's own
//                 page outside the chat.
//   upgrade_plan  owners and admins only. Creates a Checkout session on the
//                 server for the signed-in company, records it, and sends the
//                 user to Stripe with a URL-mode elicitation (never a form
//                 asking for card details). Clients without URL elicitation
//                 get the plain link. The plan changes only when Stripe's
//                 webhook says the payment went through.
// Neither tool counts against the plan (UNMETERED_TOOLS), so a company at its
// limit can still see its plan and upgrade.
// ---------------------------------------------------------------------------

export interface BillingToolDeps {
  ctx: TenantContext;
  /** The company's plan and the plan catalog (Neon, shared database). */
  plans: () => Promise<{ current: CompanyPlan; all: Plan[] }>;
  /** Units used this month (CompanyUsage, no counting). */
  used: () => Promise<number>;
  /** Creates and records a Checkout session for THIS company (owners and admins only). */
  startCheckout: (plan: PaidPlanId) => Promise<{ url: string; sessionId: string }>;
  /**
   * false for a listing that may not promote upgrades (ChatGPT's plugin
   * directory, OpenAI's guidelines 5.1): limits stay, the upgrade tool and
   * every upgrade link are left out (DISTRIBUTION.md).
   */
  upsell: boolean;
  codec: RequestStateCodec<ConfirmState>;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const planSchema = z.object({
  id: z.enum(["free", "pro", "team"]),
  name: z.string(),
  price_usd_per_month: z.number(),
  monthly_units: z.number().int(),
});

const myPlanOutput = z.object({
  plan: planSchema,
  status: z.enum(["active", "past_due", "canceled"]),
  period: z.string().describe("The usage month, YYYY-MM (UTC)."),
  used: z.number().int().describe("Usage units used this month."),
  limit: z.number().int().describe("Usage units the plan allows a month."),
  resets_at: z.string().describe("When usage starts again from 0 (UTC)."),
  units_rule: z.string(),
  plans: z.array(planSchema).describe("Every plan, cheapest first."),
  can_upgrade: z.boolean().describe("True if this user may upgrade (owner or admin) and a higher plan exists."),
  upgrade_url: z.string().nullable().describe("A Stripe Checkout link for the next plan, for an owner or admin. It opens OUTSIDE the chat; null otherwise."),
});

export const UNITS_RULE = "One tool call is 1 unit. A sales report is 15 units per month it covers (a year is 180). get_my_plan and upgrade_plan are free.";

const toPlan = (p: Plan) => ({ id: p.id, name: p.name, price_usd_per_month: p.price_usd_cents / 100, monthly_units: p.monthly_units });

const toolError = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

/** True when the client says, on this request, that it can open a URL-mode elicitation. */
function clientSupportsUrlElicitation(extra: ServerContext): boolean {
  const envelope = (extra.mcpReq.envelope ?? {}) as Record<string, unknown>;
  const caps = envelope[CLIENT_CAPABILITIES_META_KEY] as { elicitation?: { url?: unknown } } | undefined;
  return caps?.elicitation?.url !== undefined;
}

/** The next plan up, or null on the top plan. */
function nextPlan(current: Plan, all: Plan[]): Plan | null {
  return all.find((p) => p.rank > current.rank && p.id !== "free") ?? null;
}

export function registerBilling(server: McpServer, deps: BillingToolDeps): void {
  const { ctx } = deps;
  const isAdmin = ctx.role === "admin";

  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Show my plan and usage",
      description:
        "Show the user's company plan (Free, Pro or Team), how many usage units it has used this month, its monthly limit and when usage resets. Use it when the user asks about their plan, usage, limits, billing, or why a call was refused for reaching the limit. It never takes payment; for an owner or admin it gives an upgrade link that opens Stripe's own page outside the chat.",
      inputSchema: z.object({}),
      outputSchema: myPlanOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGET_URIS.myPlan } },
    },
    async () => {
      let current: CompanyPlan;
      let all: Plan[];
      let used: number;
      try {
        ({ current, all } = await deps.plans());
        used = await deps.used();
      } catch (error) {
        tenantLog(ctx, "plan_read_failed", { error: (error as Error).message.slice(0, 200) });
        return toolError("The plan could not be read just now. Try again in a moment.");
      }
      const next = nextPlan(current.plan, all);
      const canUpgrade = deps.upsell && isAdmin && next !== null;
      let upgradeUrl: string | null = null;
      if (canUpgrade && next) {
        try {
          upgradeUrl = (await deps.startCheckout(next.id as PaidPlanId)).url;
        } catch (error) {
          tenantLog(ctx, "checkout_link_failed", { error: (error as Error).message.slice(0, 200) });
        }
      }
      const limit = current.plan.monthly_units;
      const structured = {
        plan: toPlan(current.plan),
        status: current.status,
        period: currentPeriod(),
        used,
        limit,
        resets_at: periodResetsAt(),
        units_rule: UNITS_RULE,
        plans: all.map(toPlan),
        can_upgrade: canUpgrade,
        upgrade_url: upgradeUrl,
      };
      const lines = [
        `Plan: ${current.plan.name} (${current.status}). Used ${used} of ${limit} units this month (${structured.period}); usage resets ${structured.resets_at.slice(0, 10)}.`,
        UNITS_RULE,
      ];
      if (upgradeUrl && next) lines.push(`Upgrade to ${next.name} ($${next.price_usd_cents / 100} a month, ${next.monthly_units} units) on Stripe's page, outside the chat: ${upgradeUrl}`);
      else if (deps.upsell && !isAdmin && next) lines.push("Only an owner or admin of the company can change its plan.");
      return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: structured };
    },
  );

  // A listing that may not promote upgrades (ChatGPT's directory) has no upgrade tool.
  if (!deps.upsell) return;

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Start an upgrade of the user's company to the Pro or Team plan. Only an owner or admin may do it. It opens Stripe's own Checkout page OUTSIDE the chat, where the user pays; never ask the user for card details in the chat. The plan changes only after Stripe confirms the payment, so afterwards call get_my_plan to check.",
      inputSchema: z.object({ plan: z.enum(PAID_PLANS).describe("The plan to move to: pro or team.") }),
      outputSchema: z.object({
        status: z.enum(["checkout_opened", "checkout_link"]).describe("checkout_opened: the user opened Stripe's page. checkout_link: show checkout_url to the user to open."),
        checkout_url: z.string().nullable().describe("Stripe's Checkout page, to open OUTSIDE the chat; null once it was opened."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ plan }, extra) => {
      if (!isAdmin) return toolError("Only an owner or admin of this company can change its plan. Nothing was started. Ask an admin of your company to upgrade.");

      // The retry after the user opened (or declined) the Stripe page. The SDK
      // already verified the sealed state: this company, user, app and expiry.
      const responses = extra.mcpReq.inputResponses;
      if (responses && "checkout" in responses) {
        const raw = responses.checkout as { action?: string };
        if (raw?.action !== "accept") return toolError("The user did not open the Stripe page. The plan is unchanged.");
        return {
          content: [{ type: "text", text: "Stripe's Checkout page was opened outside the chat. The plan changes only when Stripe confirms the payment (usually within seconds). Call get_my_plan to check." }],
          structuredContent: { status: "checkout_opened", checkout_url: null },
        };
      }

      let current: CompanyPlan;
      try {
        current = (await deps.plans()).current;
      } catch {
        return toolError("The plan could not be read just now. Try again in a moment.");
      }
      if (current.plan.id === plan && current.status === "active") return toolError(`The company is already on the ${current.plan.name} plan. Nothing was started.`);

      let checkout: { url: string; sessionId: string };
      try {
        checkout = await deps.startCheckout(plan);
      } catch (error) {
        tenantLog(ctx, "checkout_failed", { error: (error as Error).message.slice(0, 200) });
        const why = error instanceof BillingSetupError ? error.message : "Stripe could not be reached just now.";
        return toolError(`The upgrade could not be started: ${why} Nothing was charged.`);
      }
      tenantLog(ctx, "checkout_started", { plan });

      const message = `Open Stripe's secure Checkout page to move the company to the ${plan === "pro" ? "Pro" : "Team"} plan. You pay on Stripe's page; this chat never sees your card. The plan changes once Stripe confirms the payment.`;
      if (clientSupportsUrlElicitation(extra)) {
        // URL mode: the client shows the link and opens it outside the chat.
        const state = await deps.codec.mint({ tool: "upgrade_plan", args: await argsDigest({ plan }), nonce: checkout.sessionId }, extra);
        return inputRequired({ inputRequests: { checkout: inputRequired.elicitUrl({ message, url: checkout.url }) }, requestState: state });
      }
      // The fallback: the plain link, for the user to open themselves.
      return {
        content: [{ type: "text", text: `${message}\nShow the user this link to open in their browser (it is valid for 24 hours): ${checkout.url}` }],
        structuredContent: { status: "checkout_link", checkout_url: checkout.url },
      };
    },
  );
}
