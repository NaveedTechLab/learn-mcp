import { DurableObject } from "cloudflare:workers";
import type { EventName } from "./events";

// ---------------------------------------------------------------------------
// EventHub (step 15): ONE Durable Object per COMPANY, named org:<orgId> by
// tenantObjectName(ctx, "company") from the verified token (or, in the queue
// consumer, from the event's own company, read back from Neon under its
// row-level security). It holds that company's WEBHOOK subscriptions, and
// what each subscription has already received.
//
// Why one object per company, not per user (the trade-off, see NOTES.md):
// both events are company-wide (every member may hear about a new order or
// the month's target). With the subscriptions in each user's UserState, the
// consumer would first need a list of who subscribed, kept somewhere else.
// Here the consumer asks ONE object, named from the event's company, and can
// only ever get that company's subscribers: a company's object never holds
// another company's subscription. The cost: this object holds every member's
// subscriptions, so it limits them (10 per person, 100 per company).
//
// Poll and push need no subscription state at all (the client keeps its
// cursor), so only webhooks live here.
//
// Every call here is quick storage work, never the network: the webhook POST
// happens in the queue consumer, so a slow client never holds up the object.
// ---------------------------------------------------------------------------

export const MAX_SUBSCRIPTIONS_PER_USER = 10;
export const MAX_SUBSCRIPTIONS_PER_COMPANY = 100;
/** How many delivered event ids each subscription remembers, to drop a copy. */
export const SEEN_LIMIT = 200;

export interface DeliveryStatus {
  active: boolean;
  lastDeliveryAt: string | null;
  lastError: "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed" | null;
  failedSince: string | null;
}

export interface Subscription {
  /** A hash of (user, url, name): the same key always gets the same id. */
  id: string;
  /** Who subscribed. Re-checked as a member before EVERY delivery. */
  userId: string;
  name: EventName;
  url: string;
  /** The client's signing secret (whsec_...). Never shown back. */
  secret: string;
  createdAt: string;
  /** Epoch ms after which it lapses unless refreshed; null = no expiry. */
  expiresAt: number | null;
  delivery: DeliveryStatus;
}

export type UpsertResult = { ok: true; subscription: Subscription; created: boolean } | { ok: false; limit: "subscriptions_per_user" | "subscriptions_per_company"; max: number };

const SUB = "sub:";
const SEEN = "seen:";

export class EventHub extends DurableObject<Env> {
  private async all(): Promise<Subscription[]> {
    const map = await this.ctx.storage.list<Subscription>({ prefix: SUB });
    const now = Date.now();
    return [...map.values()].filter((s) => s.expiresAt === null || s.expiresAt > now);
  }

  /** Adds or refreshes a subscription (same id = same key: update secret and expiry). */
  async upsert(sub: Omit<Subscription, "delivery" | "createdAt">): Promise<UpsertResult> {
    const existing = await this.ctx.storage.get<Subscription>(SUB + sub.id);
    if (!existing) {
      const live = await this.all();
      if (live.filter((s) => s.userId === sub.userId).length >= MAX_SUBSCRIPTIONS_PER_USER) return { ok: false, limit: "subscriptions_per_user", max: MAX_SUBSCRIPTIONS_PER_USER };
      if (live.length >= MAX_SUBSCRIPTIONS_PER_COMPANY) return { ok: false, limit: "subscriptions_per_company", max: MAX_SUBSCRIPTIONS_PER_COMPANY };
    }
    const subscription: Subscription = {
      ...sub,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      // A successful refresh reactivates a suspended subscription (the extension says so).
      delivery: { active: true, lastDeliveryAt: existing?.delivery.lastDeliveryAt ?? null, lastError: null, failedSince: null },
    };
    await this.ctx.storage.put(SUB + sub.id, subscription);
    await this.scheduleCleanup();
    return { ok: true, subscription, created: !existing };
  }

  /** Removes one subscription, only if it is this user's. */
  async remove(id: string, userId: string): Promise<boolean> {
    const sub = await this.ctx.storage.get<Subscription>(SUB + id);
    if (!sub || sub.userId !== userId) return false;
    await this.ctx.storage.delete([SUB + id, SEEN + id]);
    return true;
  }

  /** Removes a subscription whatever its owner (the consumer, when the owner left the company). */
  async drop(id: string): Promise<void> {
    await this.ctx.storage.delete([SUB + id, SEEN + id]);
  }

  /** The live subscriptions to one event type: who, and the id. */
  async subscribersOf(name: EventName): Promise<Array<{ id: string; userId: string }>> {
    return (await this.all()).filter((s) => s.name === name && s.delivery.active).map((s) => ({ id: s.id, userId: s.userId }));
  }

  async get(id: string): Promise<Subscription | null> {
    const sub = await this.ctx.storage.get<Subscription>(SUB + id);
    if (!sub) return null;
    return sub.expiresAt === null || sub.expiresAt > Date.now() ? sub : null;
  }

  /** Did this subscription already get this event? (A copy is then dropped.) */
  async alreadyDelivered(id: string, eventId: string): Promise<boolean> {
    return ((await this.ctx.storage.get<string[]>(SEEN + id)) ?? []).includes(eventId);
  }

  async markDelivered(id: string, eventId: string): Promise<void> {
    const sub = await this.ctx.storage.get<Subscription>(SUB + id);
    if (!sub) return;
    const seen = (await this.ctx.storage.get<string[]>(SEEN + id)) ?? [];
    if (!seen.includes(eventId)) seen.push(eventId);
    await this.ctx.storage.put(SEEN + id, seen.slice(-SEEN_LIMIT));
    sub.delivery = { active: true, lastDeliveryAt: new Date().toISOString(), lastError: null, failedSince: null };
    await this.ctx.storage.put(SUB + id, sub);
  }

  async markFailed(id: string, error: DeliveryStatus["lastError"], suspend = false): Promise<void> {
    const sub = await this.ctx.storage.get<Subscription>(SUB + id);
    if (!sub) return;
    sub.delivery = { active: !suspend && sub.delivery.active, lastDeliveryAt: sub.delivery.lastDeliveryAt, lastError: error, failedSince: sub.delivery.failedSince ?? new Date().toISOString() };
    await this.ctx.storage.put(SUB + id, sub);
  }

  /** One alarm a day removes subscriptions that lapsed (and what they had seen). */
  private async scheduleCleanup(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 24 * 60 * 60 * 1000);
  }

  async alarm(): Promise<void> {
    const map = await this.ctx.storage.list<Subscription>({ prefix: SUB });
    const now = Date.now();
    const lapsed = [...map.values()].filter((s) => s.expiresAt !== null && s.expiresAt <= now);
    for (const s of lapsed) await this.ctx.storage.delete([SUB + s.id, SEEN + s.id]);
    if (map.size > lapsed.length) await this.ctx.storage.setAlarm(now + 24 * 60 * 60 * 1000);
    console.log(JSON.stringify({ object: this.ctx.id.name ?? "unnamed", event: "subscriptions_pruned", removed: lapsed.length }));
  }
}
