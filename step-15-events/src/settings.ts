import { z } from "zod";
import type { TenantClient, TenantOptions } from "./db";
import { type TenantContext, tenantKey } from "./tenant";

// ---------------------------------------------------------------------------
// Per-company settings (book lesson 19.11): the same code, each company's own
// rules. The source of truth is the company_settings table in Neon (in the
// company's own database, under row-level security). Workers KV caches it
// under tenantKey(ctx, "settings") = org:<orgId>:settings, so two companies
// can never share a cache entry. An update writes Neon, then deletes the
// cache entry, so the next read loads the new values.
// ---------------------------------------------------------------------------

export const settingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217 currency code for money amounts, like PKR or USD."),
  fiscal_year_start: z.number().int().min(1).max(12).describe("The month the company's financial year starts, 1 (January) to 12 (December)."),
  sales_threshold: z.number().min(0).describe("Orders at or above this total count as large orders, in the company's currency."),
  // Step 15: when a month's sales first reach this, the server emits the
  // sales.threshold_reached event (once per month and target).
  monthly_sales_target: z.number().positive().describe("The monthly sales target, in the company's currency. When a month's sales first reach it, subscribers get a sales.threshold_reached event."),
});

export type CompanySettings = z.infer<typeof settingsSchema>;

/** What a company without its own settings uses (Pakistan's fiscal year starts in July). */
export const DEFAULT_SETTINGS: CompanySettings = { currency: "PKR", fiscal_year_start: 7, sales_threshold: 50_000, monthly_sales_target: 500_000 };

interface SettingsRow {
  currency: string;
  fiscal_year_start: number;
  sales_threshold: string;
  monthly_sales_target: string;
}

function fromRow(r: SettingsRow): CompanySettings {
  return { currency: r.currency, fiscal_year_start: Number(r.fiscal_year_start), sales_threshold: Number(r.sales_threshold), monthly_sales_target: Number(r.monthly_sales_target) };
}

/** KV entries expire after this long even if nothing clears them (KV's minimum is 60 seconds). */
const CACHE_SECONDS = 300;

type Db = <T>(work: (client: TenantClient) => Promise<T>, options?: TenantOptions) => Promise<T>;

export interface SettingsResult {
  settings: CompanySettings;
  isDefault: boolean;
  source: "cache" | "database";
}

const cachedSchema = z.object({ settings: settingsSchema, isDefault: z.boolean() });

export async function getSettings(ctx: TenantContext, kv: KVNamespace, db: Db): Promise<SettingsResult> {
  const key = tenantKey(ctx, "settings");
  const cached = cachedSchema.safeParse(await kv.get(key, "json"));
  if (cached.success) return { ...cached.data, source: "cache" };

  const row = await db(
    async (client) =>
      (await client.query<SettingsRow>(
        "SELECT currency, fiscal_year_start, sales_threshold, monthly_sales_target FROM company_settings WHERE org_id = $1",
        [ctx.orgId],
      )).rows[0],
    { readOnly: true },
  );
  const value = row
    ? { settings: fromRow(row), isDefault: false }
    : { settings: DEFAULT_SETTINGS, isDefault: true };
  await kv.put(key, JSON.stringify(value), { expirationTtl: CACHE_SECONDS });
  return { ...value, source: "database" };
}

export async function updateSettings(ctx: TenantContext, kv: KVNamespace, db: Db, changes: Partial<CompanySettings>): Promise<CompanySettings> {
  const saved = await db(async (client) => {
    const current = (await client.query<SettingsRow>(
      "SELECT currency, fiscal_year_start, sales_threshold, monthly_sales_target FROM company_settings WHERE org_id = $1 FOR UPDATE",
      [ctx.orgId],
    )).rows[0];
    const base: CompanySettings = current
      ? fromRow(current)
      : DEFAULT_SETTINGS;
    const next = settingsSchema.parse({ ...base, ...changes });
    await client.query(
      `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, monthly_sales_target, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (org_id) DO UPDATE
         SET currency = EXCLUDED.currency, fiscal_year_start = EXCLUDED.fiscal_year_start,
             sales_threshold = EXCLUDED.sales_threshold, monthly_sales_target = EXCLUDED.monthly_sales_target,
             updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [ctx.orgId, next.currency, next.fiscal_year_start, next.sales_threshold, next.monthly_sales_target, ctx.userId],
    );
    return next;
  });
  // After the commit: the next read loads the new values from Neon.
  await kv.delete(tenantKey(ctx, "settings"));
  return saved;
}
