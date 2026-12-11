import { env, exports } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index";
import { type CompanyPlan, costOf, planStopReason, stripeSignature, verifyStripeSignature } from "../src/billing";
import { type ImportMessage, planImport } from "../src/imports";
import { BASE, callTool, connect, type Connection, db, seedCompany, sql, uniqueEmail } from "./helpers";

// Step 20: billing attack tests (the step README's prompt 5). Each must pass
// before the step is done:
//   1. a member who is not an owner or admin can't upgrade the company;
//   2. a webhook for a Checkout session recorded against A can't change B's
//      plan, even when its metadata and client_reference_id name B;
//   3. the same event delivered twice (also at once) changes the plan once;
//   4. an older event arriving after a newer one doesn't undo it;
//   5. twenty calls at once can't go past the usage limit (the company's
//      Durable Object counts them one at a time), and another company's
//      usage is untouched;
//   6. a cancellation while an import is queued stops it at its next
//      run-time check.

const QUEUE = "learn-mcp-step-20-order-imports";
const SECRET = env.STRIPE_WEBHOOK_SECRET as string;
const text = (reply: { result: { content: Array<{ text: string }> } }) => reply.result.content.map((c) => c.text).join("\n");

let a: Connection;
let b: Connection;

/** Sends a Stripe event to the webhook, signed with the test secret (or a wrong one). */
async function webhook(event: Record<string, unknown>, secret = SECRET): Promise<Response> {
  const payload = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const signature = await stripeSignature(secret, t, payload);
  return exports.default.fetch(new URL("/stripe/webhook", BASE).toString(), {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${signature}` },
    body: payload,
  });
}

const sessionId = () => `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
const subId = () => `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
const eventId = () => `evt_${crypto.randomUUID().replaceAll("-", "")}`;

/** Records a Checkout session against `orgId`, as upgrade_plan does (as that company). */
async function recordSession(orgId: string, userId: string, plan: "pro" | "team"): Promise<string> {
  const id = sessionId();
  await sql(async (c) => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await c.query("INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, $3, $4)", [orgId, id, plan, userId]);
    await c.query("SELECT billing_register_ref($1)", [id]);
    await c.query("COMMIT");
  });
  return id;
}

const planOf = (orgId: string) =>
  sql(async (c) => (await c.query("SELECT plan_id, status, stripe_subscription_id FROM company_plans WHERE org_id = $1", [orgId])).rows[0] ?? null);

const completed = (id: string, sub: string, created: number, metadataOrg?: string) => ({
  id: eventId(),
  type: "checkout.session.completed",
  created,
  data: { object: { id, subscription: sub, customer: "cus_test123", client_reference_id: metadataOrg ?? null, metadata: metadataOrg ? { orgId: metadataOrg, plan: "team" } : {} } },
});

beforeAll(async () => {
  a = await connect({ email: uniqueEmail("bill-a"), name: "Billing A" });
  b = await connect({ email: uniqueEmail("bill-b"), name: "Billing B" });
});

describe("the webhook trusts only Stripe's signature and our own records", () => {
  it("refuses an event with a wrong or missing signature (400) and changes nothing", async () => {
    const event = completed(await recordSession(a.orgId, a.userId, "pro"), subId(), Math.floor(Date.now() / 1000));
    expect((await webhook(event, "whsec_wrong_secret")).status).toBe(400);
    const unsigned = await exports.default.fetch(new URL("/stripe/webhook", BASE).toString(), { method: "POST", body: JSON.stringify(event) });
    expect(unsigned.status).toBe(400);
    expect(await planOf(a.orgId)).toBeNull();
  });

  it("checks the timestamp and the signature itself", async () => {
    const payload = "{}";
    const old = Math.floor(Date.now() / 1000) - 3600;
    expect(await verifyStripeSignature(payload, `t=${old},v1=${await stripeSignature(SECRET, old, payload)}`, SECRET)).toContain("tolerance");
    const now = Math.floor(Date.now() / 1000);
    expect(await verifyStripeSignature(payload, `t=${now},v1=${await stripeSignature(SECRET, now, payload)}`, SECRET)).toBeNull();
  });

  it("a session recorded against A can't change B's plan, even when its metadata names B", async () => {
    const c = await connect({ email: uniqueEmail("bill-c"), name: "Billing C" });
    const d = await connect({ email: uniqueEmail("bill-d"), name: "Billing D" });
    const id = await recordSession(c.orgId, c.userId, "pro");
    const res = await webhook(completed(id, subId(), Math.floor(Date.now() / 1000), d.orgId));
    expect(res.status).toBe(200);
    // C (whose session it is) gets the plan C chose (pro), not the "team" in the metadata.
    expect((await planOf(c.orgId))?.plan_id).toBe("pro");
    expect(await planOf(d.orgId)).toBeNull();
    // The audit row is in C's log, under the webhook's service identity.
    const audit = await sql(async (x) => (await x.query("SELECT user_id, outcome FROM audit_log WHERE org_id = $1 AND tool = 'stripe_webhook'", [c.orgId])).rows);
    expect(audit).toEqual([{ user_id: "service:stripe-webhook", outcome: "ok" }]);
  });

  it("a session nobody recorded changes nothing anywhere", async () => {
    const res = await webhook(completed(sessionId(), subId(), Math.floor(Date.now() / 1000), b.orgId));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { outcome: string }).outcome).toBe("unknown_company");
    expect(await planOf(b.orgId)).toBeNull();
  });
});

describe("repeated and late events", () => {
  it("the same event delivered twice, even at the same moment, changes the plan once", async () => {
    const e = await connect({ email: uniqueEmail("bill-e"), name: "Billing E" });
    const event = completed(await recordSession(e.orgId, e.userId, "team"), subId(), Math.floor(Date.now() / 1000));
    const [r1, r2] = await Promise.all([webhook(event), webhook(event)]);
    const outcomes = [((await r1.json()) as { outcome: string }).outcome, ((await r2.json()) as { outcome: string }).outcome].sort();
    expect(outcomes).toEqual(["applied", "duplicate"]);
    const third = (await (await webhook(event)).json()) as { outcome: string };
    expect(third.outcome).toBe("duplicate");
    const events = await sql(async (c) => Number((await c.query("SELECT count(*) FROM stripe_events WHERE event_id = $1", [event.id])).rows[0].count));
    expect(events).toBe(1);
    expect((await planOf(e.orgId))?.plan_id).toBe("team");
  });

  it("an older event arriving after a newer one doesn't undo it", async () => {
    const f = await connect({ email: uniqueEmail("bill-f"), name: "Billing F" });
    const sub = subId();
    const t = Math.floor(Date.now() / 1000);
    await webhook(completed(await recordSession(f.orgId, f.userId, "pro"), sub, t - 300));
    // Newest: the subscription was cancelled.
    await webhook({ id: eventId(), type: "customer.subscription.deleted", created: t - 100, data: { object: { id: sub, status: "canceled", customer: "cus_test123" } } });
    expect(await planOf(f.orgId)).toMatchObject({ plan_id: "free", status: "canceled" });
    // Late: an older "still active" update. Recorded, but ignored.
    const late = (await (await webhook({ id: eventId(), type: "customer.subscription.updated", created: t - 200, data: { object: { id: sub, status: "active" } } })).json()) as { outcome: string };
    expect(late.outcome).toBe("ignored_older");
    expect(await planOf(f.orgId)).toMatchObject({ plan_id: "free", status: "canceled" });
  });
});

describe("upgrades come from owners and admins only, and never through the chat", () => {
  it("a member who isn't an owner or admin is refused, and no Checkout session is recorded", async () => {
    const email = uniqueEmail("bill-member");
    const own = await connect({ email, name: "Plain Member" });
    await db().prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)").bind(crypto.randomUUID(), a.orgId, own.userId, new Date().toISOString()).run();
    const member = await connect({ email, name: "Plain Member", signIn: true, chooseOrg: a.orgId });
    const reply = await callTool(member.token, "upgrade_plan", { plan: "pro" });
    expect(reply.result.isError).toBe(true);
    expect(text(reply)).toContain("Only an owner or admin");
    const sessions = await sql(async (c) => Number((await c.query("SELECT count(*) FROM checkout_sessions WHERE org_id = $1 AND created_by = $2", [a.orgId, member.userId])).rows[0].count));
    expect(sessions).toBe(0);
    // get_my_plan works for the member, but without an upgrade link.
    const plan = await callTool(member.token, "get_my_plan");
    expect(plan.result.structuredContent).toMatchObject({ can_upgrade: false, upgrade_url: null, plan: { id: "free" } });
  });

  it("an admin's upgrade without a Stripe key fails clearly and charges nothing", async () => {
    // The tests never call Stripe (no STRIPE_SECRET_KEY): the upgrade can't start.
    const reply = await callTool(a.token, "upgrade_plan", { plan: "pro" });
    expect(reply.result.isError).toBe(true);
    expect(text(reply)).toContain("Nothing was charged");
  });
});

describe("usage limits", () => {
  let g: Connection;
  let h: Connection;
  beforeAll(async () => {
    g = await connect({ email: uniqueEmail("bill-g"), name: "Billing G" });
    h = await connect({ email: uniqueEmail("bill-h"), name: "Billing H" });
    // G is on Team, whose limit this suite lowers to 5 units; H stays on Free.
    await sql(async (c) => {
      await c.query("UPDATE plans SET monthly_units = 5 WHERE id = 'team'");
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [g.orgId]);
      await c.query("INSERT INTO company_plans (org_id, plan_id, status, last_event_at) VALUES ($1, 'team', 'active', now())", [g.orgId]);
      await c.query("COMMIT");
    });
  });
  afterAll(async () => {
    await sql((c) => c.query("UPDATE plans SET monthly_units = 10000 WHERE id = 'team'"));
  });

  it("twenty calls at once can't go past the limit, and another company's usage is untouched", async () => {
    const replies = await Promise.all(Array.from({ length: 20 }, () => callTool(g.token, "list_my_companies")));
    const ok = replies.filter((r) => !r.result.isError);
    const refused = replies.filter((r) => r.result.structuredContent?.limit_reached === true);
    expect(ok).toHaveLength(5);
    expect(refused).toHaveLength(15);
    expect(text(refused[0])).toContain("Nothing was run");
    // The plan tool still works at the limit, and says so.
    const plan = await callTool(g.token, "get_my_plan");
    expect(plan.result.structuredContent).toMatchObject({ used: 5, limit: 5, plan: { id: "team" } });
    // H, another company, is not affected by G's usage.
    expect((await callTool(h.token, "list_my_companies")).result.isError).toBeFalsy();
    expect((await callTool(h.token, "get_my_plan")).result.structuredContent).toMatchObject({ used: 1, plan: { id: "free" } });
    // Every refusal is in G's audit log as limit_reached.
    const refusedRows = await sql(async (c) => Number((await c.query("SELECT count(*) FROM audit_log WHERE org_id = $1 AND outcome = 'limit_reached'", [g.orgId])).rows[0].count));
    expect(refusedRows).toBe(15);
  });

  it("a year-long report on Pro asks first, stating its share of the month", async () => {
    const p = await connect({ email: uniqueEmail("bill-p"), name: "Billing P" });
    await sql(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [p.orgId]);
      await c.query("INSERT INTO company_plans (org_id, plan_id, status, last_event_at) VALUES ($1, 'pro', 'active', now())", [p.orgId]);
      await c.query("COMMIT");
    });
    expect(costOf("generate_sales_report", { year: 2025 })).toBe(180);
    const first = await callTool(p.token, "generate_sales_report", { year: 2025 });
    expect(first.result.structuredContent?.needs_confirmation).toBe(true);
    expect(text(first)).toContain("180 of your 1500 monthly usage units");
    // Nothing was counted or started yet.
    expect((await callTool(p.token, "get_my_plan")).result.structuredContent).toMatchObject({ used: 0 });
    const runs = await sql(async (c) => Number((await c.query("SELECT count(*) FROM sales_reports WHERE org_id = $1", [p.orgId])).rows[0].count));
    expect(runs).toBe(0);
  });
});

describe("a cancellation stops queued work", () => {
  it("planStopReason stops work started before the plan went down, and only that", () => {
    const plan: CompanyPlan = { plan: { id: "free", name: "Free", rank: 0, price_usd_cents: 0, monthly_units: 100, stripe_price_id: null }, status: "canceled", downgraded_at: "2026-12-01T10:00:00.000Z" };
    expect(planStopReason(plan, Date.parse("2026-12-01T09:00:00Z"))).toContain("cancelled or downgraded");
    expect(planStopReason(plan, Date.parse("2026-12-01T11:00:00Z"))).toBeNull();
  });

  it("an import queued on Pro stops at its next check after the subscription is cancelled", async () => {
    const k = await connect({ email: uniqueEmail("bill-k"), name: "Billing K" });
    expect(await seedCompany(k.orgId)).toBe(125);
    const sub = subId();
    const t = Math.floor(Date.now() / 1000);
    await webhook(completed(await recordSession(k.orgId, k.userId, "pro"), sub, t - 60));
    const { customer, product } = await sql(async (c) => ({
      customer: (await c.query("SELECT name FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [k.orgId])).rows[0].name as string,
      product: (await c.query("SELECT name FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [k.orgId])).rows[0].name as string,
    }));
    const importId = crypto.randomUUID();
    const plan = planImport(`customer,product,quantity,order_date\n${customer},${product},1,2026-10-01`, { orgId: k.orgId, userId: k.userId, requestId: "r" }, importId);
    await sql((c) => c.query("INSERT INTO imports (org_id, import_id, created_by, total_rows, total_batches) VALUES ($1, $2, $3, $4, $5)", [k.orgId, importId, k.userId, plan.totalRows, plan.messages.length]));
    // Queued now, on Pro.
    const queued: ImportMessage[] = plan.messages.map((m) => ({ ...m, startedAt: Date.now() - 1000 }));
    // Then the subscription is cancelled, before the consumer runs.
    await webhook({ id: eventId(), type: "customer.subscription.deleted", created: t, data: { object: { id: sub, status: "canceled" } } });
    const batch = createMessageBatch(QUEUE, queued.map((body, i) => ({ id: `bill${i}`, timestamp: new Date(), attempts: 1, body })));
    const ctx = createExecutionContext();
    await worker.queue?.(batch as MessageBatch<unknown>, env, ctx);
    await getQueueResult(batch, ctx);
    const state = await sql(async (c) => ({
      status: (await c.query("SELECT status FROM imports WHERE org_id = $1 AND import_id = $2", [k.orgId, importId])).rows[0]?.status as string,
      orders: Number((await c.query("SELECT count(*) FROM orders WHERE import_id = $1", [importId])).rows[0].count),
    }));
    expect(state).toEqual({ status: "refused", orders: 0 });
  });
});
