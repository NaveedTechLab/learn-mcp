import type { TenantClient } from "./db";

// ---------------------------------------------------------------------------
// Step 20: plans, usage units and Stripe (book lessons 17.9 and 20.15).
//
//   - The SERVER decides, on every tool call, whether the company's plan
//     allows it (src/guard.ts). Never the model, never a widget.
//   - Usage is counted per company in a Durable Object (src/usage-meter.ts).
//   - Payment happens on Stripe's own Checkout page, reached by a link,
//     outside the chat. The plan changes only when Stripe's webhook says so.
//
// This file holds the pure parts (plans, costs, signature check, webhook
// decisions) and the SQL. It never reads env: src/index.ts passes in the
// Stripe key, the webhook secret and the database functions.
// ---------------------------------------------------------------------------

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
export const PAID_PLANS = ["pro", "team"] as const;
export type PaidPlanId = (typeof PAID_PLANS)[number];

export interface Plan {
  id: PlanId;
  name: string;
  rank: number;
  price_usd_cents: number;
  monthly_units: number;
  stripe_price_id: string | null;
}

export interface CompanyPlan {
  plan: Plan;
  status: "active" | "past_due" | "canceled";
  /** ISO time the plan last went down, or null. */
  downgraded_at: string | null;
}

/** Units a sales report uses per month it covers. A year is 180 units. */
export const REPORT_UNITS_PER_MONTH = 15;
/** A call that uses at least this share of the monthly limit asks the user first. */
export const CONFIRM_SHARE = 0.1;
/** Tools that never count: the user must always be able to see their plan and upgrade. */
export const UNMETERED_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);

const MONTH = /^(\d{4})-(\d{2})$/;
function monthIndex(value: unknown): number | null {
  const m = typeof value === "string" ? MONTH.exec(value) : null;
  return m ? Number(m[1]) * 12 + Number(m[2]) - 1 : null;
}

/** How many months a report call asks for (a year, or from_month to to_month). At least 1. */
export function reportMonths(args: Record<string, unknown>): number {
  if (args.year !== undefined) return 12;
  const from = monthIndex(args.from_month);
  const to = monthIndex(args.to_month) ?? from;
  if (from === null || to === null) return 1;
  return Math.max(1, to - from + 1);
}

/** The units one call uses. Fixed rules, from the tool and its arguments only. */
export function costOf(tool: string, args: Record<string, unknown>): number {
  if (UNMETERED_TOOLS.has(tool)) return 0;
  if (tool === "generate_sales_report" || tool === "start_sales_report") return REPORT_UNITS_PER_MONTH * reportMonths(args);
  return 1;
}

/** The usage period: the calendar month in UTC, "YYYY-MM". */
export function currentPeriod(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

/** The first moment of the next period, when usage starts again from 0. */
export function periodResetsAt(now = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

// ---------------------------------------------------------------------------
// SQL (always inside forTenant: the company is set for the transaction)
// ---------------------------------------------------------------------------

const PLAN_COLUMNS = "p.id, p.name, p.rank, p.price_usd_cents, p.monthly_units, p.stripe_price_id";

export async function listPlans(client: TenantClient): Promise<Plan[]> {
  return (await client.query<Plan>(`SELECT ${PLAN_COLUMNS} FROM plans p ORDER BY p.rank`)).rows;
}

/** The company's plan (no row = Free, active). */
export async function companyPlan(client: TenantClient, orgId: string): Promise<CompanyPlan> {
  const row = (
    await client.query<Plan & { status: CompanyPlan["status"]; downgraded_at: string | null }>(
      `SELECT ${PLAN_COLUMNS}, cp.status, to_char(cp.downgraded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS downgraded_at
         FROM company_plans cp JOIN plans p ON p.id = cp.plan_id
        WHERE cp.org_id = $1`,
      [orgId],
    )
  ).rows[0];
  if (row) {
    const { status, downgraded_at, ...plan } = row;
    return { plan, status, downgraded_at };
  }
  const free = (await client.query<Plan>(`SELECT ${PLAN_COLUMNS} FROM plans p WHERE p.id = 'free'`)).rows[0];
  return { plan: free, status: "active", downgraded_at: null };
}

/** Records a Checkout session against the company set in this transaction. */
export async function recordCheckoutSession(client: TenantClient, orgId: string, sessionId: string, planId: PaidPlanId, userId: string): Promise<void> {
  await client.query("INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, $3, $4)", [orgId, sessionId, planId, userId]);
  await client.query("SELECT billing_register_ref($1)", [sessionId]);
}

// ---------------------------------------------------------------------------
// Stripe's webhook signature (https://docs.stripe.com/webhooks#verify-manually)
// ---------------------------------------------------------------------------

/** How old a signed webhook may be. Stripe's own libraries use 5 minutes. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Constant-time compare of two hex strings. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function stripeSignature(secret: string, timestamp: number, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${payload}`)));
}

/**
 * Checks the Stripe-Signature header (t=<unix>,v1=<hex>[,v1=...]) against
 * the RAW body. Returns null when it is valid, or why it is not.
 */
export async function verifyStripeSignature(payload: string, header: string | null, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<string | null> {
  if (!header) return "missing Stripe-Signature header";
  const parts = header.split(",").map((p) => p.trim().split("="));
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v ?? "");
  if (!Number.isInteger(t) || signatures.length === 0) return "malformed Stripe-Signature header";
  if (Math.abs(nowSeconds - t) > SIGNATURE_TOLERANCE_SECONDS) return "signature timestamp outside the tolerance";
  const expected = await stripeSignature(secret, t, payload);
  return signatures.some((s) => sameHex(s, expected)) ? null : "signature does not match";
}

// ---------------------------------------------------------------------------
// The webhook
// ---------------------------------------------------------------------------

/** The parts of a Stripe event this server reads. Everything else is ignored. */
export interface StripeEvent {
  id: string;
  type: string;
  created: number;
  data: { object: Record<string, unknown> };
}

export const HANDLED_EVENTS = ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"] as const;

export type WebhookOutcome =
  | { kind: "applied"; orgId: string; plan: PlanId; status: CompanyPlan["status"] }
  | { kind: "duplicate"; orgId: string }
  | { kind: "ignored_older"; orgId: string }
  | { kind: "ignored_type" }
  | { kind: "unknown_company" };

export interface WebhookDeps {
  /** The ONE narrow lookup (billing_company_for_ref), with no company set. */
  companyForRef: (ref: string) => Promise<string | null>;
  /** Runs work for one company in the SHARED database (forTenant). */
  dbFor: <T>(orgId: string, work: (client: TenantClient) => Promise<T>) => Promise<T>;
}

const str = (v: unknown) => (typeof v === "string" ? v : null);

/** The Stripe id that leads to the company: the Checkout session, or the subscription. */
function refOf(event: StripeEvent): string | null {
  const o = event.data.object;
  if (event.type === "checkout.session.completed") return str(o.id);
  return str(o.id); // customer.subscription.*: the subscription id
}

/** What a subscription's Stripe status means for the company's plan. */
function subscriptionState(o: Record<string, unknown>): CompanyPlan["status"] {
  const s = str(o.status);
  if (s === "active" || s === "trialing") return "active";
  if (s === "past_due") return "past_due";
  return "canceled";
}

/**
 * Handles ONE verified Stripe event:
 *   1. finds the company through the stored ref (never metadata);
 *   2. inside that company's transaction, records the event id: a repeat
 *      finds it already there and does nothing;
 *   3. ignores an event older than the change already applied;
 *   4. applies the plan change.
 * Steps 2 to 4 run in one transaction, so two copies of one event delivered
 * at the same moment can't both apply (the event id is the primary key).
 */
export async function handleStripeEvent(event: StripeEvent, deps: WebhookDeps): Promise<WebhookOutcome> {
  if (!(HANDLED_EVENTS as readonly string[]).includes(event.type)) return { kind: "ignored_type" };
  const ref = refOf(event);
  if (!ref) return { kind: "unknown_company" };
  const orgId = await deps.companyForRef(ref);
  if (!orgId) return { kind: "unknown_company" };
  const createdIso = new Date(event.created * 1000).toISOString();
  const o = event.data.object;

  return deps.dbFor(orgId, async (client) => {
    // Older than what is applied? Decide BEFORE recording, so the record says so.
    const current = (await client.query<{ newer: boolean }>("SELECT last_event_at > $2::timestamptz AS newer FROM company_plans WHERE org_id = $1", [orgId, createdIso])).rows[0];
    const outcome = current?.newer ? "ignored_older" : "applied";
    const inserted = await client.query(
      "INSERT INTO stripe_events (org_id, event_id, type, event_created, outcome) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (event_id) DO NOTHING",
      [orgId, event.id, event.type, createdIso, outcome],
    );
    if (inserted.rowCount === 0) return { kind: "duplicate", orgId } as const;
    if (outcome === "ignored_older") return { kind: "ignored_older", orgId } as const;

    let plan: PlanId;
    let status: CompanyPlan["status"];
    let subscription: string | null = null;
    if (event.type === "checkout.session.completed") {
      // WHICH plan comes from OUR row for this session, not from Stripe metadata.
      const session = (await client.query<{ plan_id: PlanId }>("UPDATE checkout_sessions SET completed_at = now() WHERE org_id = $1 AND session_id = $2 RETURNING plan_id", [orgId, ref])).rows[0];
      if (!session) return { kind: "unknown_company" } as const;
      plan = session.plan_id;
      status = "active";
      subscription = str(o.subscription);
      // Later subscription events find the company through this ref.
      if (subscription) await client.query("SELECT billing_register_ref($1)", [subscription]);
    } else {
      status = event.type === "customer.subscription.deleted" ? "canceled" : subscriptionState(o);
      const items = (o.items as { data?: Array<{ price?: { id?: string } }> } | undefined)?.data ?? [];
      const priceId = items[0]?.price?.id ?? null;
      const byPrice = priceId ? (await client.query<{ id: PlanId }>("SELECT id FROM plans WHERE stripe_price_id = $1", [priceId])).rows[0]?.id : undefined;
      const existing = (await client.query<{ plan_id: PlanId }>("SELECT plan_id FROM company_plans WHERE org_id = $1", [orgId])).rows[0]?.plan_id;
      plan = status === "canceled" ? "free" : (byPrice ?? existing ?? "free");
      subscription = ref;
    }

    // Did the plan go DOWN (cancelled, unpaid, or a lower plan)? Then any
    // background work started before now stops at its next check.
    await client.query(
      `INSERT INTO company_plans AS cp (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, last_event_at, downgraded_at)
       VALUES ($1, $2, $3, $4, $5, $6, NULL)
       ON CONFLICT (org_id) DO UPDATE SET
         downgraded_at = CASE
           WHEN EXCLUDED.status <> 'active'
             OR (SELECT rank FROM plans WHERE id = EXCLUDED.plan_id) < (SELECT rank FROM plans WHERE id = cp.plan_id)
           THEN now() ELSE cp.downgraded_at END,
         plan_id = EXCLUDED.plan_id,
         status = EXCLUDED.status,
         stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, cp.stripe_customer_id),
         stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, cp.stripe_subscription_id),
         last_event_at = EXCLUDED.last_event_at,
         updated_at = now()`,
      [orgId, plan, status, str(o.customer), subscription, createdIso],
    );
    return { kind: "applied", orgId, plan, status } as const;
  });
}

/**
 * The run-time plan check for background work (a queued import, a report
 * run). Returns why the work must stop, or null. Work started BEFORE the
 * plan last went down (a cancellation or a downgrade) stops: it would
 * otherwise finish on a plan the company no longer has.
 */
export function planStopReason(plan: CompanyPlan, startedAt: Date | number | undefined): string | null {
  if (plan.status === "past_due") return "The company's subscription payment is overdue, so background work is paused.";
  if (!plan.downgraded_at || startedAt === undefined) return null;
  const started = typeof startedAt === "number" ? startedAt : startedAt.getTime();
  return Date.parse(plan.downgraded_at) > started ? "The company's plan was cancelled or downgraded after this work started, so it was stopped." : null;
}

// ---------------------------------------------------------------------------
// Stripe's API (test mode only): creating a Checkout session
// ---------------------------------------------------------------------------

export class BillingSetupError extends Error {}

export interface CheckoutRequest {
  secretKey: string;
  priceId: string;
  orgId: string;
  plan: PaidPlanId;
  successUrl: string;
  cancelUrl: string;
}

/**
 * Creates a subscription Checkout session on Stripe. Test mode only: a live
 * key is refused here, so a mistake can't charge a real card. The company id
 * goes in client_reference_id for the Stripe dashboard's sake only; the
 * webhook never trusts it (it reads checkout_sessions instead).
 */
export async function createCheckoutSession(req: CheckoutRequest, fetcher: typeof fetch = fetch): Promise<{ id: string; url: string }> {
  if (!req.secretKey.startsWith("sk_test_") && !req.secretKey.startsWith("rk_test_")) throw new BillingSetupError("Billing runs in Stripe TEST mode only, and the configured key is not a test key.");
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": req.priceId,
    "line_items[0][quantity]": "1",
    success_url: req.successUrl,
    cancel_url: req.cancelUrl,
    client_reference_id: req.orgId,
    "metadata[plan]": req.plan,
  });
  const res = await fetcher("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${req.secretKey}`, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = (await res.json()) as { id?: string; url?: string; error?: { message?: string } };
  if (!res.ok || !json.id || !json.url) throw new Error(`Stripe refused the Checkout session (${res.status}): ${json.error?.message ?? "no details"}`);
  return { id: json.id, url: json.url };
}
