import { DurableObject } from "cloudflare:workers";

// ---------------------------------------------------------------------------
// Step 20: CompanyUsage, ONE Durable Object per company, named org:<orgId>
// by tenantObjectName(ctx, "company") from the verified token (src/index.ts).
// It counts the company's usage units for the current month.
//
// Why a Durable Object: twenty calls from one company can arrive at the
// same moment on many copies of the Worker. They all reach THIS one object,
// which handles one call at a time, and consume() reads and writes its
// storage with no await in between, so no two calls see the same count. KV
// could be stale, and a count query in Neon could race (book lesson 18.11).
//
// One company's usage never counts against another's: each company has its
// own object, and the name comes only from the verified company id.
// ---------------------------------------------------------------------------

export interface UsageCheck {
  allowed: boolean;
  /** Units used this period, including this call if it was allowed. */
  used: number;
  limit: number;
  period: string;
}

export class CompanyUsage extends DurableObject<Env> {
  /**
   * Adds `units` to `period`'s count if the total stays within `limit`.
   * The limit comes from the company's plan in Neon, read by the caller on
   * this request, so a plan change takes effect on the next call.
   */
  consume(period: string, units: number, limit: number): UsageCheck {
    // The Durable Object's own synchronous storage (not Workers KV).
    const store = this.ctx.storage.kv;
    const key = `usage:${period}`;
    const used = store.get<number>(key) ?? 0;
    if (used + units > limit) return { allowed: false, used, limit, period };
    store.put(key, used + units);
    // Keep only this month and last month.
    for (const [old] of store.list({ prefix: "usage:" })) if (old < `usage:${previousPeriod(period)}`) store.delete(old);
    return { allowed: true, used: used + units, limit, period };
  }

  /** Units used in `period`, without counting anything. */
  usage(period: string): number {
    return this.ctx.storage.kv.get<number>(`usage:${period}`) ?? 0;
  }
}

function previousPeriod(period: string): string {
  const [y, m] = period.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return d.toISOString().slice(0, 7);
}
