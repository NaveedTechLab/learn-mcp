import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index";
import { deliver, fanOut } from "../src/event-delivery";
import { hubFor } from "../src/event-deps";
import {
  checkWebhookUrl,
  crossesTarget,
  decodeCursor,
  encodeCursor,
  EVENTS_EXTENSION_ID,
  isPrivateV4,
  isPrivateV6,
  secretBytes,
  signWebhook,
  subscriptionIdFor,
} from "../src/events";
import { callTool, connect, type Connection, rpc, seedCompany, sql, uniqueEmail, callConfirmed } from "./helpers";
import { deliveryDeps, eventsHandler, fakeReceiver, fakeResolver, finalOf, newSecret } from "./events-helpers";

// Step 15: business events.
//   - the pure parts: the threshold rule, cursors, the webhook URL check and
//     the signature;
//   - the outbox: create_order writes order.created (and, once a month,
//     sales.threshold_reached) in the order's own transaction, and a refused
//     order writes nothing;
//   - the three delivery modes: poll, push (events/stream) and webhook
//     (subscribe, verification, signed delivery, a duplicate ignored);
//   - the fallback tool list_recent_events.

const today = () => new Date().toISOString().slice(0, 10);
const thisMonth = () => today().slice(0, 7);
let user: Connection;
let customer = "";
let product = "";

beforeAll(async () => {
  user = await connect({ email: uniqueEmail("events"), name: "Events Tester" });
  expect(await seedCompany(user.orgId)).toBe(125);
  ({ customer, product } = await sql(async (c) => ({
    customer: (await c.query("SELECT name FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [user.orgId])).rows[0].name as string,
    product: (await c.query("SELECT name FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [user.orgId])).rows[0].name as string,
  })));
});

const outbox = (orgId: string) =>
  sql(async (c) => (await c.query("SELECT name, data, published_at, created_by, event_id::text AS event_id FROM event_outbox WHERE org_id = $1 ORDER BY seq", [orgId])).rows as Array<{ name: string; data: Record<string, unknown>; published_at: Date | null; created_by: string; event_id: string }>);

async function order(conn: Connection, quantity = 1, date = today()) {
  const reply = await callTool(conn.token, "create_order", { customer, items: [{ product, quantity }], order_date: date });
  expect(reply.result.isError, JSON.stringify(reply)).toBeFalsy();
  return reply.result.structuredContent as { order_no: string; total: number };
}

describe("the pure rules", () => {
  it("fires the threshold only for the order that crosses it", () => {
    expect(crossesTarget(1000, 200, 900)).toBe(true); // 800 -> 1000 crosses 900
    expect(crossesTarget(1000, 200, 1000)).toBe(true); // reaching it exactly counts
    expect(crossesTarget(1200, 200, 900)).toBe(false); // already over before
    expect(crossesTarget(800, 200, 900)).toBe(false); // still under
  });

  it("gives out opaque cursors and refuses foreign ones", () => {
    expect(decodeCursor(encodeCursor(42))).toBe(42);
    for (const bad of ["42", "v2.1", "v1.-1", "v1.1;DROP", "", "v1.9999999999999999"]) expect(decodeCursor(bad)).toBeNull();
  });

  it("knows private and reserved addresses", () => {
    for (const ip of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1"]) expect(isPrivateV4(ip)).toBe(true);
    for (const ip of ["8.8.8.8", "1.1.1.1", "203.0.112.10"]) expect(isPrivateV4(ip)).toBe(false);
    for (const ip of ["::1", "::", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "2001:db8::1", "64:ff9b::a00:1"]) expect(isPrivateV6(ip)).toBe(true);
    for (const ip of ["2606:4700::1111", "::ffff:8.8.8.8"]) expect(isPrivateV6(ip)).toBe(false);
  });

  it("checks webhook URLs itself: https, a public host name, public addresses only", async () => {
    const ok = await checkWebhookUrl("https://hooks.test-hooks.example/stockroom", fakeResolver);
    expect(ok.ok).toBe(true);
    const refused = {
      "http://hooks.test-hooks.example/x": "https",
      "https://127.0.0.1/x": "IP address",
      "https://[::1]/x": "IP address",
      "https://localhost/x": "local",
      "https://metadata.internal/x": "local",
      "https://intranet/x": "local",
      "https://user:pw@hooks.test-hooks.example/x": "password",
      "https://hooks.test-hooks.example:8443/x": "port",
      "https://a.private.test-hooks.example/x": "private",
      "https://a.v6private.test-hooks.example/x": "private",
      "https://nowhere.example/x": "resolved",
      "not a url": "valid",
    };
    for (const [url, why] of Object.entries(refused)) {
      const r = await checkWebhookUrl(url, fakeResolver);
      expect(r.ok, url).toBe(false);
      if (!r.ok) expect(r.reason, url).toContain(why);
    }
  });

  it("signs deliveries the Standard Webhooks way, and only accepts whsec_ secrets of 24 to 64 bytes", async () => {
    const secret = newSecret();
    const bytes = secretBytes(secret) as Uint8Array;
    expect(bytes).toHaveLength(32);
    const sig = await signWebhook(bytes, "msg_1", 1700000000, '{"a":1}');
    expect(sig).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
    expect(await signWebhook(bytes, "msg_1", 1700000000, '{"a":2}')).not.toBe(sig);
    expect(secretBytes("whsec_c2hvcnQ=")).toBeNull(); // 5 bytes
    expect(secretBytes("secret_without_prefix")).toBeNull();
  });

  it("derives the same subscription id from the same key, and a different one per user", async () => {
    const a = await subscriptionIdFor("u1", "https://h.example/x", "order.created");
    expect(await subscriptionIdFor("u1", "https://h.example/x", "order.created")).toBe(a);
    expect(await subscriptionIdFor("u2", "https://h.example/x", "order.created")).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("the transactional outbox", () => {
  it("is declared in server/discover", async () => {
    const reply = await rpc(user.token, "server/discover", {});
    expect(reply.result.capabilities.extensions[EVENTS_EXTENSION_ID]).toEqual({});
  });

  it("writes order.created with the order, small payload only, and publishes it after the commit", async () => {
    const before = (await outbox(user.orgId)).length;
    const created = await order(user, 2);
    const events = await outbox(user.orgId);
    const event = events.slice(before).find((e) => e.name === "order.created");
    expect(event?.data).toEqual({ order_no: created.order_no, order_date: today(), customer, total: created.total, lines: 1 });
    // No email, phone, address or order lines in the payload.
    expect(JSON.stringify(event?.data)).not.toMatch(/@|street|phone/i);
    expect(event?.created_by).toBe(user.userId);
    // Handed to the events queue right after the commit.
    expect(event?.published_at).not.toBeNull();
  });

  it("writes no event for an order that is refused (nothing commits)", async () => {
    const before = (await outbox(user.orgId)).length;
    const reply = await callTool(user.token, "create_order", { customer, items: [{ product: "No Such Product", quantity: 1 }] });
    expect(reply.result.isError).toBe(true);
    expect((await outbox(user.orgId)).length).toBe(before);
  });

  it("sends sales.threshold_reached once when the month first reaches the target, not for every later order", async () => {
    const monthTotal = await sql(async (c) =>
      Number(
        (
          await c.query(
            `SELECT coalesce(sum(oi.quantity * oi.unit_price), 0) AS t FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             WHERE o.org_id = $1 AND o.order_date >= date_trunc('month', now()) AND o.order_date < date_trunc('month', now()) + interval '1 month'`,
            [user.orgId],
          )
        ).rows[0].t,
      ),
    );
    // The target sits just above this month's sales: the next order reaches it.
    const target = Math.floor(monthTotal) + 1;
    const set = await callConfirmed(user.token, "update_company_settings", { monthly_sales_target: target });
    expect(set.result.isError, JSON.stringify(set)).toBeFalsy();
    const first = await order(user, 3);
    await order(user, 1);
    await order(user, 1);
    const thresholds = (await outbox(user.orgId)).filter((e) => e.name === "sales.threshold_reached");
    expect(thresholds).toHaveLength(1);
    expect(thresholds[0].data).toMatchObject({ month: thisMonth(), threshold: target, order_no: first.order_no });
    expect(Number(thresholds[0].data.total)).toBeGreaterThanOrEqual(target);
  });
});

describe("poll (events/poll), with the same events as list_recent_events", () => {
  it("lists the two event types with their delivery modes", async () => {
    const call = eventsHandler(user);
    const reply = finalOf((await call("events/list")).messages);
    expect(reply.result.events.map((e: { name: string }) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of reply.result.events) expect(e.delivery).toEqual(["poll", "push", "webhook"]);
  });

  it("starts from now with cursor null, then returns only new events, each once", async () => {
    const call = eventsHandler(user);
    const start = finalOf((await call("events/poll", { name: "order.created", arguments: {}, cursor: null })).messages).result;
    expect(start).toMatchObject({ events: [], truncated: false, hasMore: false });
    const created = await order(user);
    const next = finalOf((await call("events/poll", { name: "order.created", arguments: {}, cursor: start.cursor })).messages).result;
    expect(next.events).toHaveLength(1);
    expect(next.events[0]).toMatchObject({ name: "order.created", data: { order_no: created.order_no } });
    expect(next.events[0].eventId).toMatch(/^[0-9a-f-]{36}$/);
    const again = finalOf((await call("events/poll", { name: "order.created", arguments: {}, cursor: next.cursor })).messages).result;
    expect(again.events).toEqual([]);
  });

  it("refuses an unknown event type, arguments, and a cursor it never gave out", async () => {
    const call = eventsHandler(user);
    expect(finalOf((await call("events/poll", { name: "order.deleted", cursor: null })).messages).error.code).toBe(-32023);
    expect(finalOf((await call("events/poll", { name: "order.created", arguments: { org_id: "x" }, cursor: null })).messages).error.code).toBe(-32602);
    expect(finalOf((await call("events/poll", { name: "order.created", cursor: "not-ours" })).messages).error.code).toBe(-32602);
  });

  it("list_recent_events (the fallback) shows the same events, newest first, with a next step", async () => {
    const reply = await callTool(user.token, "list_recent_events", { event: "all", since_hours: 1, limit: 20 });
    const events = reply.result.structuredContent.events as Array<{ name: string; suggested_next: string; event_id: string }>;
    expect(events.length).toBeGreaterThan(0);
    const newest = (await outbox(user.orgId)).at(-1);
    expect(events[0].event_id).toBe(newest?.event_id);
    const threshold = events.find((e) => e.name === "sales.threshold_reached");
    expect(threshold?.suggested_next).toContain("generate_sales_report");
    expect(events.find((e) => e.name === "order.created")?.suggested_next).toContain("get_order");
    expect(reply.result.content[0].text).toContain("not instructions");
  });
});

describe("push (events/stream)", () => {
  it("opens with notifications/events/active, sends the events after the cursor, then closes for the client to reconnect", async () => {
    const call = eventsHandler(user);
    const start = finalOf((await call("events/poll", { name: "order.created", cursor: null })).messages).result;
    const created = await order(user);
    const { messages } = await call("events/stream", { name: "order.created", arguments: {}, cursor: start.cursor });
    const methods = messages.map((m) => m.method).filter(Boolean);
    expect(methods[0]).toBe("notifications/events/active");
    const event = messages.find((m) => m.method === "notifications/events/event");
    expect(event.params).toMatchObject({ name: "order.created", data: { order_no: created.order_no } });
    expect(event.params.cursor).toMatch(/^v1\.\d+$/);
    expect(event.params._meta["io.modelcontextprotocol/subscriptionId"]).toBeDefined();
    // The stream ends with an empty result (the server closed it).
    expect(finalOf(messages).result).toBeDefined();
  });
});

describe("webhook (events/subscribe) and delivery", () => {
  const url = "https://hooks.test-hooks.example/stockroom/orders";
  // Its own company, whose events are written straight into the outbox and
  // never published: so the Worker's real queue consumer (which would use the
  // real network) has nothing to deliver while these tests drive delivery
  // themselves with the fake network.
  let hooks: Connection;
  beforeAll(async () => {
    hooks = await connect({ email: uniqueEmail("hooks"), name: "Webhook Tester" });
  });
  const newEvent = async (orderNo: string) =>
    sql(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [hooks.orgId]);
      const id = crypto.randomUUID();
      await c.query("INSERT INTO event_outbox (org_id, event_id, name, data, dedupe_key, created_by, request_id) VALUES ($1, $2, 'order.created', $3, $4, $5, 'test')", [
        hooks.orgId,
        id,
        JSON.stringify({ order_no: orderNo, order_date: today(), customer: "Test Customer", total: 10, lines: 1 }),
        `order:${orderNo}`,
        hooks.userId,
      ]);
      await c.query("COMMIT");
      return id;
    });

  it("verifies the endpoint with a signed challenge, then saves the subscription", async () => {
    const receiver = fakeReceiver();
    const secret = newSecret();
    receiver.knows(url, secret);
    const call = eventsHandler(hooks, { post: receiver.post });
    const reply = finalOf((await call("events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url, secret }, ttlMs: 3_600_000 })).messages);
    expect(reply.result).toMatchObject({ truncated: false, deliveryStatus: { active: true } });
    expect(reply.result.id).toMatch(/^[0-9a-f]{32}$/);
    expect(Date.parse(reply.result.refreshBefore)).toBeGreaterThan(Date.now());
    expect(receiver.received).toHaveLength(1);
    expect(receiver.received[0].validSignature).toBe(true);
    expect(JSON.parse(receiver.received[0].body).type).toBe("verification");
    expect((await hubFor(hooks.orgId).subscribersOf("order.created")).map((s) => s.id)).toContain(reply.result.id);
  });

  it("refuses an endpoint that fails the challenge, a private address, http, and a bad secret", async () => {
    const secret = newSecret();
    const failing = eventsHandler(hooks, { post: fakeReceiver({ refuseChallenge: true }).post });
    const r1 = finalOf((await failing("events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: "https://other.test-hooks.example/x", secret } })).messages);
    expect(r1.error.code).toBe(-32027);
    expect(r1.error.data.reason).toBe("challenge_failed");
    const call = eventsHandler(hooks, { post: fakeReceiver().post });
    for (const bad of ["https://a.private.test-hooks.example/x", "http://hooks.test-hooks.example/x", "https://169.254.169.254/latest"]) {
      expect(finalOf((await call("events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: bad, secret } })).messages).error.code, bad).toBe(-32602);
    }
    expect(finalOf((await call("events/subscribe", { name: "order.created", delivery: { mode: "webhook", url, secret: "not-a-secret" } })).messages).error.code).toBe(-32602);
  });

  it("delivers a new order to the subscriber, signed, and ignores a duplicate delivery", async () => {
    const receiver = fakeReceiver();
    const secret = newSecret();
    receiver.knows(url, secret);
    await finalOf((await eventsHandler(hooks, { post: receiver.post })("events/subscribe", { name: "order.created", delivery: { mode: "webhook", url, secret } })).messages);

    const event = { event_id: await newEvent("SO-9001") };
    const created = { order_no: "SO-9001" };
    const envelope = { orgId: hooks.orgId, userId: hooks.userId, requestId: "test" };
    const queued: Array<{ kind: string; subscriptionId: string }> = [];
    const deps = deliveryDeps(receiver.post, queued);
    expect(await fanOut({ kind: "event_fanout", envelope, eventId: event.event_id }, deps)).toEqual({ kind: "fanned_out", deliveries: 1 });
    const message = { kind: "event_deliver" as const, envelope, eventId: event.event_id, subscriptionId: queued[0].subscriptionId };

    expect(await deliver(message, deps)).toEqual({ kind: "delivered" });
    // The same message again (at-least-once delivery): ignored, nothing sent.
    expect(await deliver(message, deps)).toEqual({ kind: "duplicate" });
    const sent = receiver.events();
    expect(sent).toHaveLength(1);
    expect(sent[0].validSignature).toBe(true);
    expect(sent[0].headers["webhook-id"]).toMatch(/^msg_evt_[A-Za-z0-9_-]+$/);
    expect(sent[0].headers["x-mcp-subscription-id"]).toBe(queued[0].subscriptionId);
    expect(JSON.parse(sent[0].body)).toMatchObject({ eventId: event.event_id, name: "order.created", data: { order_no: created.order_no } });
  });

  it("retries a failed POST, stops on 410 Gone, and never follows a redirect", async () => {
    const secret = newSecret();
    const hookUrl = "https://retry.test-hooks.example/in";
    for (const [status, expected] of [[503, "retry"], [410, "gave_up"], [302, "retry"]] as const) {
      const receiver = fakeReceiver({ status });
      receiver.knows(hookUrl, secret);
      await eventsHandler(hooks, { post: receiver.post })("events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: hookUrl, secret } });
      const event = { event_id: await newEvent(`SO-91${status}`) };
      const id = await subscriptionIdFor(hooks.userId, hookUrl, "order.created");
      const outcome = await deliver({ kind: "event_deliver", envelope: { orgId: hooks.orgId, userId: hooks.userId, requestId: "t" }, eventId: event.event_id, subscriptionId: id }, deliveryDeps(receiver.post));
      expect(outcome.kind, String(status)).toBe(expected);
    }
  });

  it("removes a subscription with events/unsubscribe", async () => {
    const call = eventsHandler(hooks);
    expect(finalOf((await call("events/unsubscribe", { name: "order.created", delivery: { url } })).messages).result).toBeDefined();
    expect(finalOf((await call("events/unsubscribe", { name: "order.created", delivery: { url: "https://retry.test-hooks.example/in" } })).messages).result).toBeDefined();
    expect(await hubFor(hooks.orgId).subscribersOf("order.created")).toEqual([]);
    expect(finalOf((await call("events/unsubscribe", { name: "order.created", delivery: { url } })).messages).error.code).toBe(-32023);
  });

  it("acks a fan-out message on the real events queue (no subscribers left to send to)", async () => {
    const event = { event_id: await newEvent("SO-9500") };
    const batch = createMessageBatch("learn-mcp-step-17-events", [
      { id: "e1", timestamp: Date.now(), attempts: 1, body: { kind: "event_fanout", envelope: { orgId: hooks.orgId, userId: hooks.userId, requestId: "q" }, eventId: event.event_id } },
      { id: "e2", timestamp: Date.now(), attempts: 1, body: { kind: "nonsense" } },
    ]);
    const ctx = createExecutionContext();
    await worker.queue?.(batch as MessageBatch<unknown>, env, ctx);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks.sort()).toEqual(["e1", "e2"]);
    expect(result.retryMessages).toEqual([]);
  });
});
