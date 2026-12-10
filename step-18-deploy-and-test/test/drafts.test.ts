import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { DRAFT_TTL_MS, type Draft, mergeItems, rateDecision, WRITE_LIMIT, WRITE_WINDOW_MS } from "../src/user-state";
import { callTool, connect, type Connection, seedCompany, sql, uniqueEmail, callConfirmed } from "./helpers";

// Step 11: the UserState Durable Object (draft order, rate limit, alarm) and
// the draft tools on top of it. Each test uses its OWN object name or its
// own signed-in user, so no test spends another test's rate-limit calls or
// reads another test's draft (they would share one object otherwise).

const objectFor = (name: string) => env.USER_STATE.get(env.USER_STATE.idFromName(name));
const freshObject = () => objectFor(tenantObjectName({ orgId: `test-org-${crypto.randomUUID().slice(0, 8)}`, userId: "u1" }));
const text = (reply: { result: { content: Array<{ text: string }> } }) => reply.result.content.map((c) => c.text).join("\n");

describe("the rate limit (pure)", () => {
  it("allows 20 calls in a minute, refuses the 21st, and says when one is free again", () => {
    let stamps: number[] = [];
    const start = 1_000_000;
    for (let i = 0; i < WRITE_LIMIT; i++) {
      const r = rateDecision(stamps, start + i * 100);
      expect(r.check.allowed).toBe(true);
      stamps = r.stamps;
    }
    const refused = rateDecision(stamps, start + 5_000);
    expect(refused.check).toMatchObject({ allowed: false, limit: WRITE_LIMIT });
    // The first call (at `start`) leaves the window at start + 60 s: 55 s later.
    if (!refused.check.allowed) expect(refused.check.retryAfterSeconds).toBe(55);
    // A sliding window: once the first call is a minute old, one more is allowed.
    expect(rateDecision(stamps, start + WRITE_WINDOW_MS + 1).check.allowed).toBe(true);
  });
});

describe("merging draft lines (pure)", () => {
  it("adds quantities for the same product in any letter case, and refuses what create_order would", () => {
    const merged = mergeItems([{ product: "Cricket Bat", quantity: 2 }], [{ product: "cricket bat", quantity: 3 }, { product: "Football", quantity: 1 }]);
    expect(merged).toEqual({ ok: true, items: [{ product: "Cricket Bat", quantity: 5 }, { product: "Football", quantity: 1 }] });
    expect(mergeItems([{ product: "Ball", quantity: 9_999 }], [{ product: "Ball", quantity: 2 }]).ok).toBe(false);
    const many = Array.from({ length: 21 }, (_, i) => ({ product: `P${i}`, quantity: 1 }));
    expect(mergeItems([], many).ok).toBe(false);
  });
});

describe("UserState, called directly", () => {
  it("lets exactly 20 of 30 truly simultaneous write calls through", async () => {
    const state = freshObject();
    // All 30 are sent at once, without awaiting each other. The object takes
    // them one at a time, so none can read a stale count.
    const results = await Promise.all(Array.from({ length: 30 }, () => state.checkWrite()));
    expect(results.filter((r) => r.allowed)).toHaveLength(WRITE_LIMIT);
    const refused = results.filter((r) => !r.allowed);
    expect(refused).toHaveLength(10);
    for (const r of refused) if (!r.allowed) expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("keeps a draft between calls and sets an alarm 24 hours after the last change", async () => {
    const state = freshObject();
    expect(await state.getDraft()).toBeNull();
    const first = await state.addToDraft({ customer: "Some Shop", items: [{ product: "Ball", quantity: 2 }] });
    const second = await state.addToDraft({ items: [{ product: "ball", quantity: 1 }] });
    expect(first.ok && second.ok).toBe(true);
    const draft = (await state.getDraft()) as Draft;
    expect(draft).toMatchObject({ customer: "Some Shop", items: [{ product: "Ball", quantity: 3 }] });
    if (first.ok) expect(draft.draftId).toBe(first.draft.draftId); // the same draft, not a new one
    const alarm = await runInDurableObject(state, (_instance, ctx) => ctx.storage.getAlarm());
    expect(alarm).toBeGreaterThan(Date.now() + DRAFT_TTL_MS - 60_000);
  });

  it("the alarm clears a draft left untouched for 24 hours", async () => {
    const state = freshObject();
    await state.addToDraft({ customer: "Old Shop", items: [{ product: "Ball", quantity: 1 }] });
    // Pretend the last change was 25 hours ago.
    await runInDurableObject(state, async (_instance, ctx) => {
      const draft = (await ctx.storage.get<Draft>("draft")) as Draft;
      await ctx.storage.put("draft", { ...draft, updatedAt: new Date(Date.now() - 25 * 3_600_000).toISOString() });
    });
    expect(await runDurableObjectAlarm(state)).toBe(true);
    expect(await state.getDraft()).toBeNull();
  });

  it("the alarm keeps a draft that was touched since, and waits for its new deadline", async () => {
    const state = freshObject();
    await state.addToDraft({ customer: "Busy Shop", items: [{ product: "Ball", quantity: 1 }] });
    expect(await runDurableObjectAlarm(state)).toBe(true);
    expect(await state.getDraft()).not.toBeNull();
    const alarm = await runInDurableObject(state, (_instance, ctx) => ctx.storage.getAlarm());
    expect(alarm).not.toBeNull();
  });

  it("clearDraft with a draft id clears only that draft, never a newer one", async () => {
    const state = freshObject();
    await state.addToDraft({ customer: "Shop", items: [{ product: "Ball", quantity: 1 }] });
    expect(await state.clearDraft("00000000-0000-4000-8000-000000000000")).toBe(false);
    expect(await state.getDraft()).not.toBeNull();
    expect(await state.clearDraft()).toBe(true);
    expect(await state.getDraft()).toBeNull();
  });
});

describe("the draft tools", () => {
  let user: Connection;
  beforeAll(async () => {
    user = await connect({ email: uniqueEmail("drafts"), name: "Draft Rep" });
    expect(await seedCompany(user.orgId)).toBe(125);
  });

  it("builds an order over several calls, then submits it to Neon once", async () => {
    const one = await callTool(user.token, "add_to_draft", { customer: "Karachi Sports Mart", items: [{ product: "Cricket Bat (English Willow)", quantity: 2 }] });
    expect(one.result.isError, text(one)).toBeFalsy();
    const two = await callTool(user.token, "add_to_draft", { items: [{ product: "cricket bat (english willow)", quantity: 3 }] });
    expect(two.result.structuredContent.items).toEqual([{ product: "Cricket Bat (English Willow)", quantity: 5 }]);

    // A name the order would refuse is refused NOW, and the draft is unchanged.
    const bad = await callTool(user.token, "add_to_draft", { items: [{ product: "Flying Carpet", quantity: 1 }] });
    expect(bad.result.isError).toBe(true);
    expect(text(bad)).toContain("The draft was not changed");

    const view = await callTool(user.token, "view_draft");
    expect(view.result.structuredContent).toMatchObject({ has_draft: true, customer: "Karachi Sports Mart", items: [{ quantity: 5 }] });
    const draftId = view.result.structuredContent.draft_id as string;

    const submitted = await callTool(user.token, "submit_draft");
    expect(submitted.result.isError, text(submitted)).toBeFalsy();
    const order = submitted.result.structuredContent;
    expect(order).toMatchObject({ customer: "Karachi Sports Mart", already_submitted: false, draft_id: draftId, draft_cleared: true });
    expect(order.lines).toEqual([expect.objectContaining({ product: "Cricket Bat (English Willow)", quantity: 5 })]);
    expect((await callTool(user.token, "view_draft")).result.structuredContent.has_draft).toBe(false);

    // In Neon: exactly one order for this draft, for this company, by this user.
    const rows = await sql(async (c) => (await c.query("SELECT order_no, created_by FROM orders WHERE org_id = $1 AND draft_id = $2", [user.orgId, draftId])).rows);
    expect(rows).toEqual([{ order_no: order.order_no, created_by: user.userId }]);
  });

  it("a retry after a lost reply (the order saved, the draft not cleared) does not create a second order", async () => {
    await callTool(user.token, "add_to_draft", { customer: "Karachi Sports Mart", items: [{ product: "Cricket Bat (English Willow)", quantity: 1 }] });
    const state = objectFor(tenantObjectName(user));
    const saved = (await state.getDraft()) as Draft;
    const first = (await callTool(user.token, "submit_draft")).result.structuredContent;
    // Simulate the failure: the draft comes back, exactly as it was.
    await runInDurableObject(state, (_instance, ctx) => ctx.storage.put("draft", saved));

    const retry = await callTool(user.token, "submit_draft");
    expect(retry.result.isError, text(retry)).toBeFalsy();
    expect(retry.result.structuredContent).toMatchObject({ order_no: first.order_no, already_submitted: true });
    expect(text(retry)).toContain("no second order");
    const count = await sql(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND draft_id = $2", [user.orgId, saved.draftId])).rows[0].n);
    expect(count).toBe(1);
  });

  it("refuses to submit an empty draft or one with no customer, and clear_draft throws a draft away", async () => {
    const empty = await callTool(user.token, "submit_draft");
    expect(empty.result.isError).toBe(true);
    expect(text(empty)).toContain("No order was created");
    await callTool(user.token, "add_to_draft", { items: [{ product: "Cricket Bat (English Willow)", quantity: 1 }] });
    const noCustomer = await callTool(user.token, "submit_draft");
    expect(text(noCustomer)).toContain("no customer");
    const cleared = await callConfirmed(user.token, "clear_draft");
    expect(cleared.result.structuredContent).toEqual({ cleared: true });
    expect((await callTool(user.token, "view_draft")).result.structuredContent.has_draft).toBe(false);
  });
});

describe("the per-user write limit, through the tools", () => {
  it("refuses the 21st write in a minute with when to try again, changes nothing, and leaves read-only tools working", async () => {
    const rep = await connect({ email: uniqueEmail("limit"), name: "Busy Rep" });
    expect(await seedCompany(rep.orgId)).toBe(125);
    const before = await sql(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [rep.orgId])).rows[0].n);
    for (let i = 0; i < WRITE_LIMIT; i++) {
      const ok = await callConfirmed(rep.token, "clear_draft");
      expect(ok.result.isError, `call ${i + 1}: ${text(ok)}`).toBeFalsy();
    }
    // Any write tool now, including create_order, is refused BEFORE it runs.
    const refused = await callTool(rep.token, "create_order", { customer: "Karachi Sports Mart", items: [{ product: "Cricket Bat (English Willow)", quantity: 1 }] });
    expect(refused.result.isError).toBe(true);
    expect(text(refused)).toMatch(/Rate limit reached.*Nothing was changed.*Try again in \d+ second/s);
    const after = await sql(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [rep.orgId])).rows[0].n);
    expect(after).toBe(before);
    // Reading is not limited.
    expect((await callTool(rep.token, "view_draft")).result.isError).toBeFalsy();
    expect((await callTool(rep.token, "list_orders", { page_size: 1 })).result.isError).toBeFalsy();
  });
});
