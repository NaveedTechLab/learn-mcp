import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantClient, TenantOptions } from "./db";
import type { DeliveryStatus, Subscription, UpsertResult } from "./event-hub";
import {
  decodeCursor,
  encodeCursor,
  EVENT_NAMES,
  EVENT_TYPES,
  type EventName,
  EVENTS_EXTENSION_ID,
  eventsAfter,
  latestSeq,
  newWebhookId,
  occurrence,
  type PostResult,
  RETENTION_MS,
  secretBytes,
  skippedBefore,
  subscriptionIdFor,
  type UrlCheck,
  webhookHeaders,
} from "./events";
import { type TenantContext, tenantLog } from "./tenant";

// ---------------------------------------------------------------------------
// The MCP Events extension's methods (io.modelcontextprotocol/events, Beta,
// for protocol revision 2026-07-28), step 15.
//
//   events/list         the two event types and their payload schemas
//   events/poll         POLL: events after a cursor, read from the outbox
//   events/stream       PUSH: a long request; events go out as notifications
//                       on it while it is open (here at most 25 seconds, then
//                       the server closes it and the client reconnects with
//                       its cursor, which the extension allows)
//   events/subscribe    WEBHOOK: register (or refresh) an https URL, after
//                       checking it and a signed verification challenge
//   events/unsubscribe  WEBHOOK: remove one
//
// Every method acts for the VERIFIED caller only: the company and user come
// from the token (the factory binds them in deps), no method takes either as
// input, and a cursor carries no company. So a client can only ever read or
// subscribe to its own company's events.
//
// Like the Tasks methods (step 14), these are registered with their own Zod
// schemas: the SDK (@modelcontextprotocol/server 2.4.0) has no Events types.
// ---------------------------------------------------------------------------

/** The extension's own error codes (spec, "Error Handling"). */
export const EventsError = {
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026,
  CallbackEndpointError: -32027,
} as const;

/** How long a poller should wait before asking again when nothing more is waiting. */
export const NEXT_POLL_MS = 30_000;
/** At most this many events per poll answer. */
export const MAX_POLL_EVENTS = 100;
/** Webhook subscriptions last a day unless the client asks for less (or refreshes). */
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type Db = <T>(work: (client: TenantClient) => Promise<T>, options?: TenantOptions) => Promise<T>;

/** What the methods need, bound by the factory to ONE verified caller. */
export interface EventsMcpDeps {
  ctx: TenantContext;
  db: Db;
  /** The caller's company's EventHub (named org:<orgId> from the token). */
  hub: {
    upsert: (sub: Omit<Subscription, "delivery" | "createdAt">) => Promise<UpsertResult>;
    remove: (id: string, userId: string) => Promise<boolean>;
  };
  checkUrl: (url: string) => Promise<UrlCheck>;
  post: (url: URL, headers: Record<string, string>, body: string) => Promise<PostResult>;
  now?: () => number;
  /** How long one push stream stays open, how often it looks for new events, and its heartbeat. */
  stream?: { maxMs: number; pollMs: number; heartbeatMs: number };
}

const noArguments = z.object({}).strict();
const cursorParam = z.string().max(40).nullable().optional();
const subscriptionParams = {
  name: z.string().max(100),
  arguments: z.record(z.string(), z.unknown()).optional(),
};
const pollParams = z.object({
  ...subscriptionParams,
  cursor: cursorParam,
  maxAgeMs: z.number().int().min(0).optional(),
  maxEvents: z.number().int().min(1).optional(),
});
const streamParams = z.object({
  ...subscriptionParams,
  cursor: cursorParam,
  maxAgeMs: z.number().int().min(0).optional(),
  heartbeatMs: z.number().int().min(0).optional(),
});
const subscribeParams = z.object({
  ...subscriptionParams,
  delivery: z.object({ mode: z.string().max(20), url: z.string().max(2000), secret: z.string().max(200) }),
  cursor: cursorParam,
  maxAgeMs: z.number().int().min(0).optional(),
  ttlMs: z.number().int().min(0).nullable().optional(),
});
const unsubscribeParams = z.object({ ...subscriptionParams, delivery: z.object({ url: z.string().max(2000) }) });
const listParams = z.object({ cursor: z.string().max(40).optional() });

const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

/** The event type, or the extension's NotFound. */
function eventName(name: string): EventName {
  if (!(EVENT_NAMES as readonly string[]).includes(name)) throw new ProtocolError(EventsError.NotFound, `No event type named "${name}". Call events/list for the types.`, { kind: "event" });
  return name as EventName;
}

/** No event here takes subscription arguments (the company comes from the token). */
function checkArguments(args: Record<string, unknown> | undefined): void {
  if (args !== undefined && !noArguments.safeParse(args).success) throw invalid("These events take no arguments: your company comes from your sign-in.");
}

/** The seq a cursor stands for; null = "start from now". */
function cursorSeq(cursor: string | null | undefined): number | null {
  if (cursor === null || cursor === undefined) return null;
  const seq = decodeCursor(cursor);
  if (seq === null) throw invalid("This cursor is not one this server gave out. Start again with cursor null.");
  return seq;
}

const constantTimeEqual = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

/** Registers the five methods and declares the extension in server/discover. */
export function registerEvents(server: McpServer, deps: EventsMcpDeps): void {
  const low = server.server;
  const { ctx, db } = deps;
  const now = deps.now ?? Date.now;
  const streamCfg = deps.stream ?? { maxMs: 25_000, pollMs: 3_000, heartbeatMs: 10_000 };

  /** The replay floor: never older than retention, nor than maxAgeMs if given. */
  const floorFor = (maxAgeMs?: number) => new Date(Math.max(now() - RETENTION_MS, maxAgeMs === undefined ? 0 : now() - maxAgeMs));

  low.setRequestHandler("events/list", { params: listParams }, async () => ({ resultType: "complete", events: EVENT_TYPES }));

  low.setRequestHandler("events/poll", { params: pollParams }, async (p) => {
    const name = eventName(p.name);
    checkArguments(p.arguments);
    const after = cursorSeq(p.cursor);
    const limit = Math.min(p.maxEvents ?? 50, MAX_POLL_EVENTS);
    return db(
      async (client) => {
        // cursor null: start from NOW. No history, just the cursor to poll with next.
        if (after === null) return { resultType: "complete", events: [], cursor: encodeCursor(await latestSeq(client, ctx.orgId)), truncated: false, hasMore: false, nextPollMs: NEXT_POLL_MS };
        const notBefore = floorFor(p.maxAgeMs);
        const rows = await eventsAfter(client, ctx.orgId, { names: [name], afterSeq: after, notBefore, limit: limit + 1 });
        const page = rows.slice(0, limit);
        const truncated = await skippedBefore(client, ctx.orgId, name, after, notBefore);
        const last = page.at(-1)?.seq ?? (truncated ? await latestSeq(client, ctx.orgId) : after);
        return { resultType: "complete", events: page.map(occurrence), cursor: encodeCursor(last), truncated, hasMore: rows.length > limit, nextPollMs: NEXT_POLL_MS };
      },
      { readOnly: true },
    );
  });

  low.setRequestHandler("events/stream", { params: streamParams }, async (p, extra) => {
    const name = eventName(p.name);
    checkArguments(p.arguments);
    const meta = { "io.modelcontextprotocol/subscriptionId": extra.mcpReq.id };
    // The client may ask for a heartbeat; we grant between 5 and 30 seconds.
    const heartbeatMs = Math.min(30_000, Math.max(5_000, p.heartbeatMs ?? streamCfg.heartbeatMs));
    const requested = cursorSeq(p.cursor);
    const notBefore = floorFor(p.maxAgeMs);
    let seq = await db((client) => (requested === null ? latestSeq(client, ctx.orgId) : Promise.resolve(requested)), { readOnly: true });
    const truncated = requested !== null && (await db((client) => skippedBefore(client, ctx.orgId, name, requested, notBefore), { readOnly: true }));
    const notify = (method: string, params: Record<string, unknown>) => extra.mcpReq.notify({ method, params: { ...params, _meta: meta } } as Parameters<typeof extra.mcpReq.notify>[0]);

    await notify("notifications/events/active", { cursor: encodeCursor(seq), truncated, heartbeatMs });
    tenantLog(ctx, "events_stream_open", { name });
    const deadline = now() + streamCfg.maxMs;
    let lastSent = now();
    const signal = extra.mcpReq.signal;
    while (!signal.aborted && now() < deadline) {
      const events = await db((client) => eventsAfter(client, ctx.orgId, { names: [name], afterSeq: seq, notBefore, limit: 50 }), { readOnly: true });
      for (const e of events) {
        await notify("notifications/events/event", { ...occurrence(e), cursor: encodeCursor(e.seq) });
        seq = e.seq;
        lastSent = now();
      }
      if (now() - lastSent >= heartbeatMs) {
        await notify("notifications/events/heartbeat", { cursor: encodeCursor(seq) });
        lastSent = now();
      }
      await sleep(Math.min(streamCfg.pollMs, Math.max(0, deadline - now())), signal);
    }
    // The server closes the stream; the client reconnects with its last cursor.
    return { resultType: "complete", _meta: meta };
  });

  low.setRequestHandler("events/subscribe", { params: subscribeParams }, async (p) => {
    const name = eventName(p.name);
    checkArguments(p.arguments);
    if (p.delivery.mode !== "webhook") throw invalid("events/subscribe is for webhook delivery. For poll use events/poll, for push events/stream.");
    if (!secretBytes(p.delivery.secret)) throw invalid('delivery.secret must be "whsec_" followed by base64 of 24 to 64 random bytes.');
    cursorSeq(p.cursor);
    const checked = await deps.checkUrl(p.delivery.url);
    if (!checked.ok) throw invalid(`This webhook URL can't be used: ${checked.reason}.`);
    const url = checked.url.toString();
    const id = await subscriptionIdFor(ctx.userId, url, name);

    // The endpoint proves it wants these events: it must echo a random
    // challenge, sent signed with the client's secret, in a 2xx answer.
    // (Only on the first subscribe; a refresh of the same key was verified then.)
    const challenge = newWebhookId("challenge").slice("msg_challenge_".length);
    const body = JSON.stringify({ type: "verification", challenge });
    const reply = await deps.post(checked.url, await webhookHeaders(secretBytes(p.delivery.secret) as Uint8Array, newWebhookId("verification"), id, body), body);
    let echoed = "";
    try {
      echoed = String((JSON.parse(reply.body || "{}") as { challenge?: unknown }).challenge ?? "");
    } catch {
      echoed = "";
    }
    if (reply.status < 200 || reply.status >= 300 || !constantTimeEqual(echoed, challenge)) {
      const reason: DeliveryStatus["lastError"] = reply.status === 0 ? (reply.error ?? "connection_refused") : "challenge_failed";
      throw new ProtocolError(EventsError.CallbackEndpointError, "The webhook endpoint did not answer the verification challenge.", { reason });
    }

    // ttlMs null asks for no expiry; this server grants at most 7 days.
    const ttl = p.ttlMs === null ? MAX_TTL_MS : Math.min(p.ttlMs ?? DEFAULT_TTL_MS, MAX_TTL_MS);
    const expiresAt = now() + ttl;
    const saved = await deps.hub.upsert({ id, userId: ctx.userId, name, url, secret: p.delivery.secret, expiresAt });
    if (!saved.ok) throw new ProtocolError(EventsError.ResourceExhausted, "Too many webhook subscriptions. Remove one with events/unsubscribe first.", { limit: saved.limit, max: saved.max });
    tenantLog(ctx, "events_subscribed", { name, subscription_id: id, created: saved.created });
    const cursor = await db((client) => latestSeq(client, ctx.orgId), { readOnly: true });
    return {
      resultType: "complete",
      id,
      refreshBefore: new Date(expiresAt).toISOString(),
      // Webhooks start from now: events after this cursor will be delivered.
      cursor: encodeCursor(cursor),
      truncated: false,
      deliveryStatus: saved.subscription.delivery,
    };
  });

  low.setRequestHandler("events/unsubscribe", { params: unsubscribeParams }, async (p) => {
    const name = eventName(p.name);
    checkArguments(p.arguments);
    let url: string;
    try {
      url = new URL(p.delivery.url).toString();
    } catch {
      throw invalid("delivery.url is not a valid URL.");
    }
    // The key is (this user, url, name): one person can never remove another's subscription.
    const removed = await deps.hub.remove(await subscriptionIdFor(ctx.userId, url, name), ctx.userId);
    if (!removed) throw new ProtocolError(EventsError.NotFound, "No such subscription.", { kind: "subscription" });
    tenantLog(ctx, "events_unsubscribed", { name });
    return { resultType: "complete" };
  });

  // listChanged false: the two event types are fixed, so this server never
  // sends notifications/events/list_changed.
  low.registerCapabilities({ extensions: { [EVENTS_EXTENSION_ID]: {} } });
}
