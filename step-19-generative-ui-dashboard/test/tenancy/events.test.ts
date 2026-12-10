import { beforeAll, describe, expect, it } from "vitest";
import { SHARED_PLACEMENT } from "../../src/db";
import { deliver, fanOut } from "../../src/event-delivery";
import { hubFor } from "../../src/event-deps";
import { subscriptionIdFor } from "../../src/events";
import { asConnectorWithoutTenant, callTool, connect, type Connection, db, makeDedicated, seedCompany, sql, sqlDedicated, uniqueEmail } from "../helpers";
import { deliveryDeps, eventsHandler, fakeReceiver, finalOf, newSecret } from "../events-helpers";

// Cross-tenant suite for EVENTS (step 15). Events are company data: an
// order.created event names a customer and a total. These tests try to read,
// receive, redirect or remove another company's events and subscriptions,
// and check that the subscriber's right to receive is re-checked at the
// moment of delivery (a removed member gets nothing).
//
// Two pairs of companies:
//   a (shared) and b (DEDICATED) create orders through the tools, so their
//     events go through the real outbox and publisher. They hold no webhook
//     subscriptions.
//   ha and hb hold webhook subscriptions; their events are written straight
//     into the outbox (never published), so only these tests deliver them,
//     with a fake network.

const DEDICATED = { tier: "dedicated", binding: "HYPERDRIVE_ENTERPRISE" } as const;
let a: Connection;
let b: Connection;
let ha: Connection;
let hb: Connection;
let colleague: Connection; // a member of ha, removed in a test

const today = () => new Date().toISOString().slice(0, 10);

async function firstNames(conn: Connection, database: "shared" | "dedicated") {
  return (database === "shared" ? sql : sqlDedicated)(async (c) => ({
    customer: (await c.query("SELECT name FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [conn.orgId])).rows[0].name as string,
    product: (await c.query("SELECT name FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [conn.orgId])).rows[0].name as string,
  }));
}

async function order(conn: Connection, database: "shared" | "dedicated") {
  const { customer, product } = await firstNames(conn, database);
  const reply = await callTool(conn.token, "create_order", { customer, items: [{ product, quantity: 1 }], order_date: today() });
  expect(reply.result.isError, JSON.stringify(reply)).toBeFalsy();
  return reply.result.structuredContent.order_no as string;
}

/** Writes an event straight into a company's outbox (not published). */
const newEvent = (conn: Connection, orderNo: string) =>
  sql(async (c) => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [conn.orgId]);
    const id = crypto.randomUUID();
    await c.query("INSERT INTO event_outbox (org_id, event_id, name, data, dedupe_key, created_by, request_id) VALUES ($1, $2, 'order.created', $3, $4, $5, 'test')", [
      conn.orgId,
      id,
      JSON.stringify({ order_no: orderNo, order_date: today(), customer: "Someone", total: 1, lines: 1 }),
      `order:${orderNo}`,
      conn.userId,
    ]);
    await c.query("COMMIT");
    return id;
  });

const envelope = (orgId: string, userId: string) => ({ orgId, userId, requestId: "tenancy-test" });

async function subscribe(conn: Connection, url: string, receiver = fakeReceiver()) {
  const secret = newSecret();
  receiver.knows(url, secret);
  const reply = finalOf((await eventsHandler(conn, { post: receiver.post })("events/subscribe", { name: "order.created", delivery: { mode: "webhook", url, secret } })).messages);
  expect(reply.result, JSON.stringify(reply)).toBeDefined();
  return { id: reply.result.id as string, receiver };
}

beforeAll(async () => {
  a = await connect({ email: uniqueEmail("ev-a"), name: "Events A" });
  await seedCompany(a.orgId);
  b = await connect({ email: uniqueEmail("ev-b"), name: "Events B" });
  // B is dedicated BEFORE it gets data: its rows (and events) live only in its own database.
  await makeDedicated(b.orgId);
  await seedCompany(b.orgId, "dedicated");

  ha = await connect({ email: uniqueEmail("ev-ha"), name: "Hooks A" });
  hb = await connect({ email: uniqueEmail("ev-hb"), name: "Hooks B" });
  const email = uniqueEmail("ev-colleague");
  const own = await connect({ email, name: "Events Colleague" });
  await db()
    .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
    .bind(crypto.randomUUID(), ha.orgId, own.userId, new Date().toISOString())
    .run();
  colleague = await connect({ email, name: "Events Colleague", signIn: true, chooseOrg: ha.orgId });
});

describe("reading events: poll, push and list_recent_events", () => {
  it("each company reads only its own events, and B's events live only in B's dedicated database", async () => {
    const pollA = eventsHandler(a);
    const pollB = eventsHandler(b, {}, DEDICATED);
    const startA = finalOf((await pollA("events/poll", { name: "order.created", cursor: null })).messages).result.cursor;
    const startB = finalOf((await pollB("events/poll", { name: "order.created", cursor: null })).messages).result.cursor;
    const orderA = await order(a, "shared");
    const orderB = await order(b, "dedicated");

    const seenA = finalOf((await pollA("events/poll", { name: "order.created", cursor: startA })).messages).result.events;
    const seenB = finalOf((await pollB("events/poll", { name: "order.created", cursor: startB })).messages).result.events;
    expect(seenA.map((e: { data: { order_no: string } }) => e.data.order_no)).toEqual([orderA]);
    expect(seenB.map((e: { data: { order_no: string } }) => e.data.order_no)).toEqual([orderB]);

    // B's event is in the dedicated database only.
    const sharedRows = await sql(async (c) => Number((await c.query("SELECT count(*) FROM event_outbox WHERE org_id = $1", [b.orgId])).rows[0].count));
    const dedicatedRows = await sqlDedicated(async (c) => Number((await c.query("SELECT count(*) FROM event_outbox WHERE org_id = $1", [b.orgId])).rows[0].count));
    expect(sharedRows).toBe(0);
    expect(dedicatedRows).toBeGreaterThan(0);
  });

  it("a cursor copied from company A reads only B's own events when B uses it (the company is never in the cursor)", async () => {
    const pollA = eventsHandler(a);
    const pollB = eventsHandler(b, {}, DEDICATED);
    const cursorA = finalOf((await pollA("events/poll", { name: "order.created", cursor: "v1.0" })).messages).result;
    const withAsCursor = finalOf((await pollB("events/poll", { name: "order.created", cursor: "v1.0", maxEvents: 100 })).messages).result;
    expect(cursorA.events.length).toBeGreaterThan(0);
    const aIds = new Set(cursorA.events.map((e: { eventId: string }) => e.eventId));
    expect(withAsCursor.events.some((e: { eventId: string }) => aIds.has(e.eventId))).toBe(false);
  });

  it("list_recent_events shows each company only its own events", async () => {
    const listA = (await callTool(a.token, "list_recent_events", { since_hours: 1 })).result.structuredContent.events as Array<{ event_id: string }>;
    const listB = (await callTool(b.token, "list_recent_events", { since_hours: 1 })).result.structuredContent.events as Array<{ event_id: string }>;
    expect(listA.length).toBeGreaterThan(0);
    expect(listB.length).toBeGreaterThan(0);
    const idsA = new Set(listA.map((e) => e.event_id));
    expect(listB.filter((e) => idsA.has(e.event_id))).toEqual([]);
    // And the tool takes no company: an org_id argument is refused, not used.
    const forged = await callTool(a.token, "list_recent_events", { org_id: b.orgId });
    const leaked = JSON.stringify(forged).includes(listB[0].event_id);
    expect(leaked).toBe(false);
  });

  it("the connector role sees no events at all outside a company's transaction (row-level security)", async () => {
    const rows = await asConnectorWithoutTenant(async (c) => (await c.query("SELECT count(*)::int AS n FROM event_outbox")).rows[0].n);
    expect(rows).toBe(0);
  });
});

describe("webhook subscriptions and delivery", () => {
  it("a company's fan-out reaches only its own subscribers, never another company's", async () => {
    const subA = await subscribe(ha, "https://a-hooks.test-hooks.example/in");
    const subB = await subscribe(hb, "https://b-hooks.test-hooks.example/in");
    const eventA = await newEvent(ha, "SO-A1");
    const queued: Array<{ subscriptionId: string }> = [];
    const outcome = await fanOut({ kind: "event_fanout", envelope: envelope(ha.orgId, ha.userId), eventId: eventA }, deliveryDeps(subA.receiver.post, queued));
    expect(outcome).toEqual({ kind: "fanned_out", deliveries: 1 });
    expect(queued.map((m) => m.subscriptionId)).toEqual([subA.id]);
    expect(queued.map((m) => m.subscriptionId)).not.toContain(subB.id);
  });

  it("a forged fan-out (company B's envelope, company A's event id) finds nothing and sends nothing", async () => {
    const eventA = await newEvent(ha, "SO-A2");
    const queued: unknown[] = [];
    const outcome = await fanOut({ kind: "event_fanout", envelope: envelope(hb.orgId, hb.userId), eventId: eventA }, deliveryDeps(fakeReceiver().post, queued));
    expect(outcome.kind).toBe("dropped");
    expect(queued).toEqual([]);
  });

  it("company A's id with company B's user (not a member of A) is refused before anything is read", async () => {
    const eventA = await newEvent(ha, "SO-A3");
    const queued: unknown[] = [];
    const outcome = await fanOut({ kind: "event_fanout", envelope: envelope(ha.orgId, hb.userId), eventId: eventA }, deliveryDeps(fakeReceiver().post, queued));
    expect(outcome).toMatchObject({ kind: "dropped", reason: expect.stringContaining("no longer a member") });
    expect(queued).toEqual([]);
  });

  it("a delivery naming company A with company B's subscription id is dropped: A's hub has no such subscription", async () => {
    const subB = await subscribe(hb, "https://b2-hooks.test-hooks.example/in");
    const eventA = await newEvent(ha, "SO-A4");
    const receiver = fakeReceiver();
    const outcome = await deliver({ kind: "event_deliver", envelope: envelope(ha.orgId, ha.userId), eventId: eventA, subscriptionId: subB.id }, deliveryDeps(receiver.post));
    expect(outcome.kind).toBe("dropped");
    expect(receiver.events()).toEqual([]);
  });

  it("B's subscription can't receive A's event even with B's own hub: the event is not found in B's company", async () => {
    const subB = await subscribe(hb, "https://b3-hooks.test-hooks.example/in");
    const eventA = await newEvent(ha, "SO-A5");
    const outcome = await deliver({ kind: "event_deliver", envelope: envelope(hb.orgId, hb.userId), eventId: eventA, subscriptionId: subB.id }, deliveryDeps(subB.receiver.post));
    expect(outcome).toMatchObject({ kind: "dropped", reason: "The event is not in this company." });
    expect(subB.receiver.events()).toEqual([]);
  });

  it("a member removed after subscribing gets nothing: re-checked at delivery, and their subscription is dropped", async () => {
    const sub = await subscribe(colleague, "https://colleague.test-hooks.example/in");
    await db().prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(colleague.userId, ha.orgId).run();
    const eventA = await newEvent(ha, "SO-A6");
    const outcome = await deliver({ kind: "event_deliver", envelope: envelope(ha.orgId, ha.userId), eventId: eventA, subscriptionId: sub.id }, deliveryDeps(sub.receiver.post));
    expect(outcome).toMatchObject({ kind: "dropped", reason: expect.stringContaining("Subscriber removed") });
    expect(sub.receiver.events()).toEqual([]);
    expect(await hubFor(ha.orgId).get(sub.id)).toBeNull();
  });

  it("a duplicate delivery of the same event to the same subscription is ignored", async () => {
    const sub = await subscribe(ha, "https://dup.test-hooks.example/in");
    const eventA = await newEvent(ha, "SO-A7");
    const message = { kind: "event_deliver" as const, envelope: envelope(ha.orgId, ha.userId), eventId: eventA, subscriptionId: sub.id };
    expect((await deliver(message, deliveryDeps(sub.receiver.post))).kind).toBe("delivered");
    expect((await deliver(message, deliveryDeps(sub.receiver.post))).kind).toBe("duplicate");
    expect(sub.receiver.events()).toHaveLength(1);
  });

  it("company B can't remove company A's subscription, even with the same URL", async () => {
    const url = "https://shared-url.test-hooks.example/in";
    const subA = await subscribe(ha, url);
    const reply = finalOf((await eventsHandler(hb)("events/unsubscribe", { name: "order.created", delivery: { url } })).messages);
    expect(reply.error.code).toBe(-32023);
    expect(await hubFor(ha.orgId).get(subA.id)).not.toBeNull();
    // The id is derived from the subscriber: B's id for the same URL is a different one.
    expect(await subscriptionIdFor(hb.userId, url, "order.created")).not.toBe(subA.id);
  });

  it("events/subscribe takes no company or user: arguments naming one are refused", async () => {
    const reply = finalOf(
      (await eventsHandler(hb, {}, SHARED_PLACEMENT)("events/subscribe", { name: "order.created", arguments: { org_id: ha.orgId }, delivery: { mode: "webhook", url: "https://x.test-hooks.example/in", secret: newSecret() } }))
        .messages,
    );
    expect(reply.error.code).toBe(-32602);
  });
});
