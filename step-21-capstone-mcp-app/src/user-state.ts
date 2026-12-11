import { DurableObject } from "cloudflare:workers";

// ---------------------------------------------------------------------------
// UserState (step 11): ONE Durable Object per signed-in person in one company.
//
// What it is: a small, strongly consistent store for state that must be exact
// and must survive between tool calls, but is NOT a business record:
//   - a PURCHASE-ORDER DRAFT built over several messages (add_to_po_draft,
//     view_po_draft, clear_po_draft, submit_po_draft);
//   - a RATE LIMIT: at most 20 write-tool calls per person per minute.
//
// Why a Durable Object: the /mcp handler is stateless (createMcpHandler, a
// fresh McpServer per request, nothing in module scope), and many copies of
// the Worker answer calls (book lesson 17.4). KV can be briefly out of date,
// so two parallel calls could both read "19 calls" and both pass. Every
// request for one object NAME reaches the same single object, which handles
// them one at a time, so its count can't be read stale.
//
// Its name is built ONLY by tenantObjectName() (src/tenant.ts) from the
// verified token: org:<orgId>:user:<userId>. No tool takes a name, a user or a
// company as input, so the model can never reach someone else's object, and
// the same user id in two companies gets two different objects.
//
// It holds no MCP session: unlike the old McpAgent pattern (one Durable
// Object per MCP session), the MCP handler stays stateless and this object
// holds APPLICATION state behind the verified user. Purchase orders are
// business records and live in Neon, under row-level security.
// ---------------------------------------------------------------------------

/** At most this many write-tool calls ... */
export const WRITE_LIMIT = 20;
/** ... in any sliding window of this length, per person. */
export const WRITE_WINDOW_MS = 60_000;
/** A draft untouched this long is cleared by the object's alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** Same limits as create_purchase_order (src/tools.ts). */
export const MAX_DRAFT_LINES = 20;
export const MAX_LINE_QUANTITY = 10_000;

export interface DraftItem {
  /** The product's SKU, upper case, already checked against the company's catalog. */
  sku: string;
  quantity: number;
}

export interface Draft {
  /** Random, new for every draft. Stored with the order, so a re-sent draft is never saved twice. */
  draftId: string;
  /** The supplier's exact name, as the catalog has it; null until set. */
  supplier: string | null;
  /** A short note for the supplier or the approver; empty until set. */
  note: string;
  items: DraftItem[];
  createdAt: string;
  updatedAt: string;
  /** When the alarm will clear it, unless it is touched again. */
  expiresAt: string;
}

export type RateCheck =
  | { allowed: true; limit: number; remaining: number }
  | { allowed: false; limit: number; retryAfterSeconds: number; retryAt: string };

export type DraftChange = { ok: true; draft: Draft } | { ok: false; message: string };

const DRAFT_KEY = "draft";
const WRITES_KEY = "writes";
// Step 16: used confirmations, as confirm:<nonce> -> when it expires (ms).
const CONFIRM_PREFIX = "confirm:";

/**
 * Pure: the sliding-window rate limit. `stamps` are the times of the calls
 * allowed so far. Returns the decision and the stamps to store.
 */
export function rateDecision(stamps: number[], now: number, limit = WRITE_LIMIT, windowMs = WRITE_WINDOW_MS): { check: RateCheck; stamps: number[] } {
  const recent = stamps.filter((t) => t > now - windowMs);
  if (recent.length >= limit) {
    // The oldest call in the window leaves it first; then one call is free.
    const freeAt = recent[0] + windowMs;
    return {
      check: { allowed: false, limit, retryAfterSeconds: Math.max(1, Math.ceil((freeAt - now) / 1000)), retryAt: new Date(freeAt).toISOString() },
      stamps: recent,
    };
  }
  recent.push(now);
  return { check: { allowed: true, limit, remaining: limit - recent.length }, stamps: recent };
}

/**
 * Pure: adds lines to a draft. The same product twice (any letter case) adds
 * the quantities, like a rep saying "two more of those". Refuses, with a
 * message the model can act on, anything create_purchase_order would refuse.
 */
export function mergeItems(current: DraftItem[], added: DraftItem[]): { ok: true; items: DraftItem[] } | { ok: false; message: string } {
  const items = current.map((i) => ({ ...i }));
  for (const add of added) {
    const line = items.find((i) => i.sku === add.sku);
    if (line) line.quantity += add.quantity;
    else items.push({ ...add });
  }
  if (items.length > MAX_DRAFT_LINES) {
    return { ok: false, message: `A purchase-order draft can hold at most ${MAX_DRAFT_LINES} different products, and this would make ${items.length}. Submit this draft first, then start another. The draft was not changed.` };
  }
  const tooMany = items.find((i) => i.quantity > MAX_LINE_QUANTITY);
  if (tooMany) {
    return { ok: false, message: `${tooMany.sku} would reach ${tooMany.quantity} units, more than the ${MAX_LINE_QUANTITY} allowed on one line. The draft was not changed.` };
  }
  return { ok: true, items };
}

export class UserState extends DurableObject<Env> {
  // Calls to one object are handled one at a time while it awaits its own
  // storage (input gates), so each method below reads and writes without
  // another call slipping in between. Nothing here awaits the network: slow
  // work inside the object would make every other call for this user wait.

  /** Counts one write-tool call, or refuses it with when to try again. */
  async checkWrite(): Promise<RateCheck> {
    const now = Date.now();
    const { check, stamps } = rateDecision((await this.ctx.storage.get<number[]>(WRITES_KEY)) ?? [], now);
    if (check.allowed) await this.ctx.storage.put(WRITES_KEY, stamps);
    return check;
  }

  /**
   * Step 16: marks a confirmation (its one-time nonce) as used. Returns false
   * if it was used before, so a sealed confirmation works ONCE even inside
   * its 5 minutes. Old nonces are dropped as new ones arrive.
   */
  async useConfirmation(nonce: string, expiresAt: number): Promise<boolean> {
    const key = `${CONFIRM_PREFIX}${nonce}`;
    if ((await this.ctx.storage.get<number>(key)) !== undefined) return false;
    const now = Date.now();
    const old = await this.ctx.storage.list<number>({ prefix: CONFIRM_PREFIX });
    const expired = [...old].filter(([, until]) => until <= now).map(([k]) => k);
    if (expired.length) await this.ctx.storage.delete(expired);
    await this.ctx.storage.put(key, expiresAt);
    return true;
  }

  async getDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>(DRAFT_KEY)) ?? null;
  }

  /**
   * Adds lines and/or sets the supplier and note. Starts a new draft if there is none.
   * The caller has already checked the names against the company's catalog.
   */
  async addToDraft(change: { supplier?: string; note?: string; items: DraftItem[] }): Promise<DraftChange> {
    const now = Date.now();
    const current = await this.getDraft();
    const merged = mergeItems(current?.items ?? [], change.items);
    if (!merged.ok) return merged;
    const draft: Draft = {
      draftId: current?.draftId ?? crypto.randomUUID(),
      supplier: change.supplier ?? current?.supplier ?? null,
      note: change.note ?? current?.note ?? "",
      items: merged.items,
      createdAt: current?.createdAt ?? new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + DRAFT_TTL_MS).toISOString(),
    };
    await this.ctx.storage.put(DRAFT_KEY, draft);
    // One alarm per object: setting it again moves it 24 hours past THIS change.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  /**
   * Clears the draft. With `onlyDraftId`, only if it is still that draft:
   * submit_po_draft clears the draft it saved, never a newer one started since.
   */
  async clearDraft(onlyDraftId?: string): Promise<boolean> {
    const current = await this.getDraft();
    if (!current) return false;
    if (onlyDraftId && current.draftId !== onlyDraftId) return false;
    await this.ctx.storage.delete(DRAFT_KEY);
    await this.ctx.storage.deleteAlarm();
    return true;
  }

  /**
   * The alarm: runs about 24 hours after the last change to the draft, even
   * if no request ever arrives again. Between requests the object is evicted
   * from memory; its storage stays, and the alarm wakes it just for this.
   */
  async alarm(): Promise<void> {
    const draft = await this.getDraft();
    if (!draft) return;
    const expires = Date.parse(draft.updatedAt) + DRAFT_TTL_MS;
    if (expires > Date.now()) {
      // Touched since the alarm was set: wait for the new deadline.
      await this.ctx.storage.setAlarm(expires);
      return;
    }
    await this.ctx.storage.delete(DRAFT_KEY);
    // Old rate-limit stamps are useless after a day; drop them too, so an
    // idle user's object keeps nothing at all.
    const stamps = (await this.ctx.storage.get<number[]>(WRITES_KEY)) ?? [];
    if (stamps.every((t) => t <= Date.now() - WRITE_WINDOW_MS)) await this.ctx.storage.delete(WRITES_KEY);
    // The object's name starts with the company (org:<orgId>:user:<userId>).
    console.log(JSON.stringify({ object: this.ctx.id.name ?? "unnamed", event: "draft_expired", draft_id: draft.draftId }));
  }
}
