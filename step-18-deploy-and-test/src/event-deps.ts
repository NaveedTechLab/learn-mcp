import { env } from "cloudflare:workers";
import { getAuth } from "./auth";
import type { EventDeliveryDeps } from "./event-delivery";
import { checkWebhookUrl, dohResolver, eventById, type EventMessage, postWebhook, publishPending } from "./events";
import { consumerDeps } from "./import-deps";
import { currentRole, recheckEnvelope, tenantObjectName } from "./tenant";

// ---------------------------------------------------------------------------
// The events queue's dependencies (step 15). Like an import batch or a report
// run, a queue message has no token: the consumer works from the message's
// ENVELOPE, reads the event back AS that company, and re-checks people in D1
// right before it sends anything. A separate module for the same reason as
// import-deps.ts (a non-class named export from src/index.ts would be taken
// for a Worker entrypoint).
// ---------------------------------------------------------------------------

/** Puts messages on this step's events queue (at most 100 per call). */
export async function sendEventMessages(messages: EventMessage[]): Promise<void> {
  if (messages.length === 0) return;
  await env.EVENTS.sendBatch(messages.map((body) => ({ body, contentType: "json" })));
}

/** The company's EventHub, named org:<orgId> by the tenant helper. */
export function hubFor(orgId: string): DurableObjectStub<import("./event-hub").EventHub> {
  return env.EVENT_HUB.get(env.EVENT_HUB.idFromName(tenantObjectName({ orgId, userId: "" }, "company")));
}

/** Publishes one company's unpublished events, through the tenant router. */
export async function publishFor(orgId: string): Promise<void> {
  await publishPending(await consumerDeps.dbFor(orgId), orgId, sendEventMessages);
}

export const eventDeliveryDeps: EventDeliveryDeps = {
  // Receiving events needs membership only (any member may hear about a new order).
  recheck: (envelope) => recheckEnvelope(envelope, (userId, orgId) => currentRole(getAuth(), userId, orgId), "member"),
  loadEvent: async (orgId, eventId) => (await consumerDeps.dbFor(orgId))((client) => eventById(client, orgId, eventId), { readOnly: true }),
  hub: (orgId) => {
    const hub = hubFor(orgId);
    return {
      subscribersOf: (name) => hub.subscribersOf(name),
      get: (id) => hub.get(id),
      drop: (id) => hub.drop(id),
      alreadyDelivered: (id, eventId) => hub.alreadyDelivered(id, eventId),
      markDelivered: (id, eventId) => hub.markDelivered(id, eventId),
      markFailed: (id, error, suspend) => hub.markFailed(id, error, suspend),
    };
  },
  enqueue: sendEventMessages,
  checkUrl: (url) => checkWebhookUrl(url, dohResolver),
  post: postWebhook,
  log: (envelope, event, fields = {}) => consumerDeps.log?.(envelope, event, fields),
};

/**
 * The daily SWEEPER (a cron trigger): publishes any event that is still
 * unpublished, in every company, in case a publish after a commit failed and
 * no later event came along to carry it. It runs with NO person behind it,
 * so it acts as its own service identity (book lesson 20.14) with the least
 * scope it needs: it only marks outbox rows published and queues them; the
 * delivery still re-checks every subscriber. Once a day, not every few
 * minutes, so Neon's free compute can still scale to zero.
 */
export async function sweepUnpublished(): Promise<void> {
  const orgs = await env.AUTH_DB.prepare("SELECT id FROM organization").all<{ id: string }>();
  for (const { id } of orgs.results) {
    try {
      await publishFor(id);
    } catch (error) {
      console.log(JSON.stringify({ org_id: id, actor: "service:event-sweeper", event: "sweep_failed", error: (error as Error).message.slice(0, 200) }));
    }
  }
  console.log(JSON.stringify({ actor: "service:event-sweeper", event: "sweep_done", companies: orgs.results.length }));
}
