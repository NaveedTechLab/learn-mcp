import type { DeliveryStatus, Subscription } from "./event-hub";
import {
  type EventMessage,
  eventMessageSchema,
  failureCategory,
  newWebhookId,
  occurrence,
  type PostResult,
  secretBytes,
  type StoredEvent,
  type UrlCheck,
  webhookHeaders,
} from "./events";
import type { EnvelopeCheck, TenantEnvelope } from "./tenant";

// ---------------------------------------------------------------------------
// The CONSUMER of the events queue (step 15). Two kinds of message:
//
//   event_fanout   one per event. Re-check the envelope, read the event back
//                  AS THE ENVELOPE'S COMPANY (a message whose event belongs
//                  to another company finds nothing), ask THAT company's
//                  EventHub for its subscribers, queue one delivery each.
//   event_deliver  one per (event, subscription). Re-check the SUBSCRIBER
//                  right now (removed since? their subscription is dropped
//                  and nothing is sent), skip an event this subscription
//                  already got (a duplicate delivery is ignored), check the
//                  URL again, then POST the signed event.
//
// Delivery is at least once: a message can arrive twice, and a failed POST is
// retried by the queue with growing delays, so every step above is safe to
// repeat. After its retries a delivery goes to the dead-letter queue, whose
// consumer records the failure on the subscription.
// ---------------------------------------------------------------------------

/** The company's EventHub, as the consumer uses it. */
export interface HubApi {
  subscribersOf: (name: StoredEvent["name"]) => Promise<Array<{ id: string; userId: string }>>;
  get: (id: string) => Promise<Subscription | null>;
  drop: (id: string) => Promise<void>;
  alreadyDelivered: (id: string, eventId: string) => Promise<boolean>;
  markDelivered: (id: string, eventId: string) => Promise<void>;
  markFailed: (id: string, error: DeliveryStatus["lastError"], suspend?: boolean) => Promise<void>;
}

export interface EventDeliveryDeps {
  /** Re-checks a person's CURRENT membership of the company (D1). */
  recheck: (envelope: TenantEnvelope) => Promise<EnvelopeCheck>;
  /** The event, read as ITS company (tenant router + row-level security), or null. */
  loadEvent: (orgId: string, eventId: string) => Promise<StoredEvent | null>;
  /** The company's EventHub, named from the company id: org:<orgId>. */
  hub: (orgId: string) => HubApi;
  /** Puts delivery messages on the events queue. */
  enqueue: (messages: EventMessage[]) => Promise<void>;
  /** The webhook URL check (https, public host and addresses). */
  checkUrl: (url: string) => Promise<UrlCheck>;
  /** One POST, no redirects. */
  post: (url: URL, headers: Record<string, string>, body: string) => Promise<PostResult>;
  log?: (envelope: TenantEnvelope, event: string, fields?: Record<string, string | number | boolean>) => void;
}

export type DeliveryOutcome =
  | { kind: "fanned_out"; deliveries: number }
  | { kind: "delivered" }
  | { kind: "duplicate" }
  | { kind: "dropped"; reason: string }
  | { kind: "gave_up"; reason: string }
  | { kind: "retry"; reason: string };

/** The fan-out of one event to its company's webhook subscribers. */
export async function fanOut(message: Extract<EventMessage, { kind: "event_fanout" }>, deps: EventDeliveryDeps): Promise<DeliveryOutcome> {
  const { envelope, eventId } = message;
  // 1. The person whose request caused the event must still be a member.
  const check = await deps.recheck(envelope);
  if (!check.ok) return { kind: "dropped", reason: check.reason };
  // 2. The event, read as the envelope's company. Another company's event id
  //    (a forged or mixed-up message) is simply not found here.
  const event = await deps.loadEvent(envelope.orgId, eventId);
  if (!event) return { kind: "dropped", reason: "The event is not in this company." };
  // 3. THIS company's subscribers only: the hub is named from the event's company.
  const subscribers = await deps.hub(envelope.orgId).subscribersOf(event.name);
  if (subscribers.length === 0) return { kind: "fanned_out", deliveries: 0 };
  const messages: EventMessage[] = subscribers.map((s) => ({ kind: "event_deliver", envelope, eventId, subscriptionId: s.id }));
  for (let i = 0; i < messages.length; i += 100) await deps.enqueue(messages.slice(i, i + 100));
  return { kind: "fanned_out", deliveries: messages.length };
}

/** One signed POST of one event to one subscription. */
export async function deliver(message: Extract<EventMessage, { kind: "event_deliver" }>, deps: EventDeliveryDeps, lastAttempt = false): Promise<DeliveryOutcome> {
  const { envelope, eventId, subscriptionId } = message;
  const hub = deps.hub(envelope.orgId);
  const sub = await hub.get(subscriptionId);
  if (!sub) return { kind: "dropped", reason: "The subscription no longer exists." };

  // Authority at run time: the SUBSCRIBER must still be a member right now.
  const check = await deps.recheck({ orgId: envelope.orgId, userId: sub.userId, requestId: envelope.requestId });
  if (!check.ok) {
    await hub.drop(subscriptionId);
    return { kind: "dropped", reason: `Subscriber removed: ${check.reason}` };
  }

  // A duplicate (the same event for the same subscription) is ignored.
  if (await hub.alreadyDelivered(subscriptionId, eventId)) return { kind: "duplicate" };

  const event = await deps.loadEvent(envelope.orgId, eventId);
  if (!event || event.name !== sub.name) return { kind: "dropped", reason: "The event is not in this company." };

  // DNS can change after subscribe, so the URL is checked again now.
  const url = await deps.checkUrl(sub.url);
  if (!url.ok) {
    await hub.markFailed(subscriptionId, "connection_refused", true);
    return { kind: "gave_up", reason: `Webhook URL refused: ${url.reason}` };
  }
  const secret = secretBytes(sub.secret);
  if (!secret) return { kind: "gave_up", reason: "The subscription's secret is not valid." };

  const body = JSON.stringify(occurrence(event));
  const result = await deps.post(url.url, await webhookHeaders(secret, newWebhookId(), subscriptionId, body), body);
  if (result.status >= 200 && result.status < 300) {
    await hub.markDelivered(subscriptionId, eventId);
    return { kind: "delivered" };
  }
  // 410 Gone: the receiver says "stop". 413: it will never accept this body.
  if (result.status === 410 || result.status === 413) {
    await hub.markFailed(subscriptionId, "http_4xx");
    return { kind: "gave_up", reason: `The webhook answered ${result.status}.` };
  }
  // A redirect is a failure: we never follow one (it could point inside a network).
  await hub.markFailed(subscriptionId, failureCategory(result), lastAttempt);
  return { kind: "retry", reason: result.status === 0 ? (result.error ?? "connection_refused") : `HTTP ${result.status}` };
}

/** How long to wait before retrying a delivery: 10 s, 20 s, 40 s ... at most 5 minutes. */
export function deliveryRetryDelay(attempts: number): number {
  return Math.min(300, 10 * 2 ** Math.max(0, attempts - 1));
}

/** The queue() handler for the events queue and its dead-letter queue. */
export async function handleEventBatch(batch: MessageBatch<unknown>, deps: EventDeliveryDeps, deadLetter = false): Promise<void> {
  const log = deps.log ?? (() => {});
  for (const message of batch.messages) {
    const parsed = eventMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      console.error(JSON.stringify({ event: "event_message_invalid", queue: batch.queue, message_id: message.id }));
      message.ack();
      continue;
    }
    const body = parsed.data;
    if (deadLetter) {
      // Every retry failed: record it on the subscription (fan-outs only log).
      if (body.kind === "event_deliver") await deps.hub(body.envelope.orgId).markFailed(body.subscriptionId, "http_5xx", true).catch(() => {});
      log(body.envelope, "event_dead_letter", { kind: body.kind, event_id: body.eventId });
      message.ack();
      continue;
    }
    try {
      const outcome = body.kind === "event_fanout" ? await fanOut(body, deps) : await deliver(body, deps, message.attempts >= 4);
      log(body.envelope, body.kind, {
        event_id: body.eventId,
        outcome: outcome.kind,
        ...("reason" in outcome ? { reason: outcome.reason.slice(0, 200) } : {}),
        ...(outcome.kind === "fanned_out" ? { deliveries: outcome.deliveries } : {}),
        attempts: message.attempts,
      });
      if (outcome.kind === "retry") message.retry({ delaySeconds: deliveryRetryDelay(message.attempts) });
      else message.ack();
    } catch (error) {
      // Neon, D1 or the hub could not be reached: nothing was sent, so retrying is safe.
      log(body.envelope, "event_message_retry", { kind: body.kind, event_id: body.eventId, attempts: message.attempts, error: (error as Error).message.slice(0, 200) });
      message.retry({ delaySeconds: deliveryRetryDelay(message.attempts) });
    }
  }
}
