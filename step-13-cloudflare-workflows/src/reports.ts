import { z } from "zod";
import type { TenantClient } from "./db";

// ---------------------------------------------------------------------------
// Year-end sales reports (step 13): the SQL and the arithmetic. The Workflow
// that runs them step by step is src/report-workflow.ts; the tools that start,
// check and approve it are in src/tools.ts.
//
// Every function here takes a client that is ALREADY inside one company's
// transaction (forTenant, through the tenant router), and still names the
// company in every WHERE, so row-level security and the query agree.
// ---------------------------------------------------------------------------

/** Orders per page. A year of a small distributor's sales is a few pages. */
export const REPORT_PAGE_SIZE = 100;
/** A run stops with an error rather than read forever (Workflows allow 1,024 steps on the free plan). */
export const MAX_REPORT_PAGES = 200;
/** How many products and customers the report ranks. */
export const REPORT_TOP_N = 10;
/** The type of the approval event approve_report sends and the Workflow waits for. */
export const APPROVAL_EVENT = "report-approval";
/** How long a saved report waits for an admin before it expires. */
export const APPROVAL_TIMEOUT = "7 days";

// ---------------------------------------------------------------------------
// What the Workflow is given (its params) and what approve_report sends.
// The envelope is built from the VERIFIED context by the tool; the Workflow
// re-checks it against D1 before anything consequential.
// ---------------------------------------------------------------------------

const envelopeSchema = z.object({
  orgId: z.string().min(1).max(128),
  userId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
});

export const reportParamsSchema = z.object({
  kind: z.literal("sales_report"),
  envelope: envelopeSchema,
  year: z.number().int().min(2000).max(2100),
});
export type ReportParams = z.infer<typeof reportParamsSchema>;

/** The approval event's payload: WHO approved, as an envelope (re-checked before publishing). */
export const approvalPayloadSchema = z.object({ approver: envelopeSchema });
export type ApprovalPayload = z.infer<typeof approvalPayloadSchema>;

// ---------------------------------------------------------------------------
// Reading one page. A step saves its RESULT, so a page step returns only the
// page's partial sums (a few hundred bytes), never the raw orders: a retried
// or replayed run reuses the saved sums, and the saved state stays small.
// ---------------------------------------------------------------------------

/** Money is summed in whole cents (integers), so adding pages in any order gives the same total. */
export interface PageSums {
  orders: number;
  revenueCents: number;
  byMonth: Record<string, { orders: number; revenueCents: number }>;
  byProduct: Record<string, { units: number; revenueCents: number }>;
  byCustomer: Record<string, { orders: number; revenueCents: number }>;
}

export interface PageResult {
  page: number;
  /** The last order_id read, or null when this was the last page. */
  nextCursor: number | null;
  partial: PageSums;
}

// Keyset paging by order_id: a stable order, so page 2 is the same page 2 on
// every retry (OFFSET would shift if an order were added meanwhile).
export const REPORT_PAGE_SQL = `WITH page AS (
  SELECT order_id, order_date, customer_id FROM orders
  WHERE org_id = $1 AND order_date >= $2::date AND order_date < $3::date AND order_id > $4
  ORDER BY order_id
  LIMIT $5
)
SELECT p.order_id,
       to_char(p.order_date, 'YYYY-MM') AS month,
       c.name AS customer,
       pr.name AS product,
       oi.quantity,
       round(oi.quantity * oi.unit_price * 100)::bigint AS cents
FROM page p
JOIN customers c ON c.org_id = $1 AND c.customer_id = p.customer_id
JOIN order_items oi ON oi.org_id = $1 AND oi.order_id = p.order_id
JOIN products pr ON pr.org_id = $1 AND pr.product_id = oi.product_id
ORDER BY p.order_id`;

/** The first day of the year and of the next year, as dates. */
export function yearRange(year: number): [string, string] {
  return [`${year}-01-01`, `${year + 1}-01-01`];
}

/** Sums one page's rows. Pure, so the tests can check it without a database. */
export function sumPage(rows: Array<{ order_id: number; month: string; customer: string; product: string; quantity: number; cents: string | number }>): PageSums {
  const p: PageSums = { orders: 0, revenueCents: 0, byMonth: {}, byProduct: {}, byCustomer: {} };
  const seen = new Set<number>();
  for (const r of rows) {
    const cents = Number(r.cents);
    const firstLineOfOrder = !seen.has(r.order_id);
    seen.add(r.order_id);
    p.revenueCents += cents;
    const m = (p.byMonth[r.month] ??= { orders: 0, revenueCents: 0 });
    m.revenueCents += cents;
    const pr = (p.byProduct[r.product] ??= { units: 0, revenueCents: 0 });
    pr.units += r.quantity;
    pr.revenueCents += cents;
    const c = (p.byCustomer[r.customer] ??= { orders: 0, revenueCents: 0 });
    c.revenueCents += cents;
    if (firstLineOfOrder) {
      p.orders++;
      m.orders++;
      c.orders++;
    }
  }
  return p;
}

/**
 * Reads ONE page of the year's orders and records progress on the run's row.
 * Idempotent: the read is the same on every retry (keyset paging), and the
 * progress write only ever raises pages_read (GREATEST).
 */
export async function readReportPage(client: TenantClient, orgId: string, runId: string, year: number, page: number, afterOrderId: number): Promise<PageResult> {
  const [from, to] = yearRange(year);
  const rows = (await client.query(REPORT_PAGE_SQL, [orgId, from, to, afterOrderId, REPORT_PAGE_SIZE])).rows;
  const orderIds = [...new Set(rows.map((r) => Number(r.order_id)))];
  await client.query(
    "UPDATE sales_reports SET pages_read = GREATEST(pages_read, $3), stage = 'reading orders' WHERE org_id = $1 AND run_id = $2 AND status = 'running'",
    [orgId, runId, page],
  );
  return {
    page,
    // A full page may have more after it; a short page is the last one.
    nextCursor: orderIds.length === REPORT_PAGE_SIZE ? orderIds[orderIds.length - 1] : null,
    partial: sumPage(rows.map((r) => ({ ...r, order_id: Number(r.order_id), quantity: Number(r.quantity) }))),
  };
}

// ---------------------------------------------------------------------------
// The finished report: what get_report_status shows. Small on purpose.
// ---------------------------------------------------------------------------

export interface SalesReport {
  year: number;
  currency_note: string;
  totals: { orders: number; revenue: number; average_order_value: number };
  months: Array<{ month: string; orders: number; revenue: number }>;
  best_month: string | null;
  top_products: Array<{ product: string; units: number; revenue: number }>;
  top_customers: Array<{ customer: string; orders: number; revenue: number }>;
}

const money = (cents: number) => Math.round(cents) / 100;

/**
 * Adds the pages' partial sums into one report. Pure and deterministic
 * (sorted, ties broken by name), so the same pages always give the same JSON:
 * the save step can be retried and writes exactly the same report.
 */
export function buildReport(year: number, partials: PageSums[]): SalesReport {
  const total: PageSums = { orders: 0, revenueCents: 0, byMonth: {}, byProduct: {}, byCustomer: {} };
  for (const p of partials) {
    total.orders += p.orders;
    total.revenueCents += p.revenueCents;
    for (const [k, v] of Object.entries(p.byMonth)) {
      const t = (total.byMonth[k] ??= { orders: 0, revenueCents: 0 });
      t.orders += v.orders;
      t.revenueCents += v.revenueCents;
    }
    for (const [k, v] of Object.entries(p.byProduct)) {
      const t = (total.byProduct[k] ??= { units: 0, revenueCents: 0 });
      t.units += v.units;
      t.revenueCents += v.revenueCents;
    }
    for (const [k, v] of Object.entries(p.byCustomer)) {
      const t = (total.byCustomer[k] ??= { orders: 0, revenueCents: 0 });
      t.orders += v.orders;
      t.revenueCents += v.revenueCents;
    }
  }
  // All twelve months, so a month with no sales shows as 0 rather than missing.
  const months = Array.from({ length: 12 }, (_, i) => {
    const month = `${year}-${String(i + 1).padStart(2, "0")}`;
    const m = total.byMonth[month] ?? { orders: 0, revenueCents: 0 };
    return { month, orders: m.orders, revenue: money(m.revenueCents) };
  });
  const best = months.filter((m) => m.revenue > 0).sort((a, b) => b.revenue - a.revenue || a.month.localeCompare(b.month))[0];
  const byRevenue = <T extends { revenueCents: number }>(entries: Array<[string, T]>) =>
    entries.sort(([an, a], [bn, b]) => b.revenueCents - a.revenueCents || an.localeCompare(bn)).slice(0, REPORT_TOP_N);
  return {
    year,
    currency_note: "Amounts are in the company's currency (see get_company_settings).",
    totals: {
      orders: total.orders,
      revenue: money(total.revenueCents),
      average_order_value: total.orders ? money(total.revenueCents / total.orders) : 0,
    },
    months,
    best_month: best?.month ?? null,
    top_products: byRevenue(Object.entries(total.byProduct)).map(([product, v]) => ({ product, units: v.units, revenue: money(v.revenueCents) })),
    top_customers: byRevenue(Object.entries(total.byCustomer)).map(([customer, v]) => ({ customer, orders: v.orders, revenue: money(v.revenueCents) })),
  };
}

// ---------------------------------------------------------------------------
// The run's row in sales_reports. Every write is idempotent (migration 014).
// ---------------------------------------------------------------------------

export type ReportStatus = "running" | "awaiting_approval" | "published" | "refused" | "expired" | "failed";

/** The tool records the run BEFORE it starts the Workflow, so the first step always finds it. */
export async function recordRun(client: TenantClient, orgId: string, runId: string, userId: string, year: number): Promise<void> {
  await client.query("INSERT INTO sales_reports (org_id, run_id, created_by, year) VALUES ($1, $2, $3, $4)", [orgId, runId, userId, year]);
}

/** The Workflow engine refused to start the run: say so on the row. */
export async function markStartFailed(client: TenantClient, orgId: string, runId: string): Promise<void> {
  await client.query(
    "UPDATE sales_reports SET status = 'failed', stage = 'could not start', finished_at = now() WHERE org_id = $1 AND run_id = $2 AND status = 'running'",
    [orgId, runId],
  );
}

/** The run's row, but only if it belongs to this company AND was started by this user. */
export async function findRun(client: TenantClient, orgId: string, runId: string, startedBy: string): Promise<{ status: ReportStatus; year: number } | null> {
  const row = (await client.query<{ status: ReportStatus; year: number }>(
    "SELECT status, year FROM sales_reports WHERE org_id = $1 AND run_id = $2 AND created_by = $3",
    [orgId, runId, startedBy],
  )).rows[0];
  return row ?? null;
}

/** Saves the finished report and moves the run to waiting. Retried: same JSON, same row. */
export async function saveReport(client: TenantClient, orgId: string, runId: string, report: SalesReport): Promise<void> {
  await client.query(
    `UPDATE sales_reports
     SET report = $3::jsonb, status = 'awaiting_approval', stage = 'waiting for approval', saved_at = coalesce(saved_at, now())
     WHERE org_id = $1 AND run_id = $2 AND status IN ('running', 'awaiting_approval')`,
    [orgId, runId, JSON.stringify(report)],
  );
}

/**
 * Ends a run that is not finished yet: published, refused or expired. The
 * status moves only ONCE: a retry, or a second approval, finds it already
 * moved and changes nothing. Returns the status the row has afterwards.
 */
export async function finishRun(
  client: TenantClient,
  orgId: string,
  runId: string,
  outcome: { status: "published"; approvedBy: string } | { status: "refused"; reason: string } | { status: "expired" },
): Promise<ReportStatus> {
  const stage = { published: "published", refused: "refused", expired: "approval timed out" }[outcome.status];
  await client.query(
    `UPDATE sales_reports
     SET status = $3, stage = $4, approved_by = $5, refused_reason = $6, finished_at = now()
     WHERE org_id = $1 AND run_id = $2 AND status IN ('running', 'awaiting_approval')`,
    [
      orgId,
      runId,
      outcome.status,
      stage,
      outcome.status === "published" ? outcome.approvedBy : null,
      outcome.status === "refused" ? outcome.reason.slice(0, 300) : null,
    ],
  );
  const row = (await client.query<{ status: ReportStatus }>("SELECT status FROM sales_reports WHERE org_id = $1 AND run_id = $2", [orgId, runId])).rows[0];
  return row?.status ?? "failed";
}

// ---------------------------------------------------------------------------
// get_report_status: the company's runs, newest first.
// ---------------------------------------------------------------------------

export interface ReportRunRow {
  run_id: string;
  year: number;
  status: ReportStatus;
  stage: string;
  pages_read: number;
  started_by_you: boolean;
  approved_by_you: boolean;
  refused_reason: string | null;
  started_at: string;
  finished_at: string | null;
  report: SalesReport | null;
}

/** One run (by id) or the latest 5, of THIS company only. */
export async function listRuns(client: TenantClient, orgId: string, userId: string, runId: string | null): Promise<ReportRunRow[]> {
  const rows = (await client.query(
    `SELECT run_id::text, year, status, stage, pages_read, created_by = $2 AS started_by_you,
            coalesce(approved_by = $2, false) AS approved_by_you, refused_reason,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
            to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at,
            report
     FROM sales_reports
     WHERE org_id = $1 AND ($3::uuid IS NULL OR run_id = $3::uuid)
     ORDER BY created_at DESC
     LIMIT 5`,
    [orgId, userId, runId],
  )).rows;
  return rows.map((r) => ({ ...r, pages_read: Number(r.pages_read), year: Number(r.year) })) as ReportRunRow[];
}

/** For approve_report: the run's status in this company, or null if it isn't one of the company's runs. */
export async function runStatus(client: TenantClient, orgId: string, runId: string): Promise<ReportStatus | null> {
  const row = (await client.query<{ status: ReportStatus }>("SELECT status FROM sales_reports WHERE org_id = $1 AND run_id = $2", [orgId, runId])).rows[0];
  return row?.status ?? null;
}
