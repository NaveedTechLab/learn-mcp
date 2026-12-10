// Step 19: the intent-driven sales dashboard (book lesson 20.10, "approved
// parts"). The model never writes a screen. It picks a period and up to four
// PANELS from a fixed list, and the server fills each panel with live data
// for the caller's company only. The dashboard widget
// (widgets/sales-dashboard) draws each panel with the shared widget library
// (widgets/shared/components.tsx).
//
// Each panel is fed from the store that holds its data (book lesson 20.15):
//   kpis, trend, top_products, top_customers, orders, lapsed_customers -> Neon
//   draft   -> the caller's own Durable Object (UserState)
//   imports -> Neon's imports table, written by the queue consumer
//   reports -> Neon's sales_reports table, written by the Workflow
//
// Payloads stay small (book lesson 20.8): totals are summed in SQL, and no
// panel sends more than 10 rows.
import { z } from "zod";
import type { TenantClient } from "./db";
import { listOrders, salesSummary } from "./orders";
import { answerQuestion, type Row } from "./sales";
import { DATA_NOTE, quoteData } from "./untrusted";

export const PANEL_KINDS = ["kpis", "trend", "top_products", "top_customers", "orders", "lapsed_customers", "draft", "imports", "reports"] as const;
export type PanelKind = (typeof PANEL_KINDS)[number];

export const PERIODS = ["this_month", "last_month", "this_quarter", "last_quarter", "year_to_date", "last_year", "last_12_months", "all_time"] as const;
export type PeriodName = (typeof PERIODS)[number];

/** At most this many rows in a list panel, so the chat stays fast. */
export const PANEL_ROWS = 10;
export const MAX_PANELS = 4;

export interface DashboardPeriod {
  name: PeriodName | "custom";
  label: string;
  /** First and last day, inclusive (YYYY-MM-DD); null for all time. */
  from: string | null;
  to: string | null;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Turns a named period into dates, counted from `today` (UTC). Pure, so it is unit-tested. */
export function resolveDashboardPeriod(name: PeriodName, today: string): DashboardPeriod {
  const t = new Date(`${today}T00:00:00Z`);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth();
  const q = Math.floor(m / 3);
  const span = (from: Date, to: Date, label: string): DashboardPeriod => ({ name, label, from: iso(from), to: iso(to) });
  switch (name) {
    case "this_month":
      return span(utc(y, m, 1), t, `${MONTHS[m]} ${y} so far`);
    case "last_month": {
      const s = utc(y, m - 1, 1);
      return span(s, utc(y, m, 0), `${MONTHS[s.getUTCMonth()]} ${s.getUTCFullYear()}`);
    }
    case "this_quarter":
      return span(utc(y, q * 3, 1), t, `Q${q + 1} ${y} so far`);
    case "last_quarter": {
      const s = utc(y, q * 3 - 3, 1);
      return span(s, utc(y, q * 3, 0), `Q${Math.floor(s.getUTCMonth() / 3) + 1} ${s.getUTCFullYear()}`);
    }
    case "year_to_date":
      return span(utc(y, 0, 1), t, `${y} so far`);
    case "last_year":
      return span(utc(y - 1, 0, 1), utc(y - 1, 11, 31), String(y - 1));
    case "last_12_months":
      return span(utc(y, m - 11, 1), t, "Last 12 months");
    case "all_time":
      return { name, label: "All time", from: null, to: null };
  }
}

/** The period of the same length just before this one, for the KPI comparison. */
export function previousPeriod(p: DashboardPeriod): { from: string; to: string } | null {
  if (!p.from || !p.to) return null;
  const from = new Date(`${p.from}T00:00:00Z`);
  const to = new Date(`${p.to}T00:00:00Z`);
  // Whole calendar months (a month, a quarter, a year): the same number of months before.
  const lastDay = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() + 1, 0)).getUTCDate();
  if (from.getUTCDate() === 1 && to.getUTCDate() === lastDay) {
    const months = monthsIn({ from: p.from, to: p.to });
    const start = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() - months, 1));
    return { from: iso(start), to: iso(new Date(from.getTime() - 86_400_000)) };
  }
  const days = Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1;
  const prevTo = new Date(from.getTime() - 86_400_000);
  const prevFrom = new Date(prevTo.getTime() - (days - 1) * 86_400_000);
  return { from: iso(prevFrom), to: iso(prevTo) };
}

/** Change from `before` to `now` in percent, one decimal; null when there is nothing to compare with. */
export function percentChange(now: number, before: number): number | null {
  if (!before) return null;
  return Math.round(((now - before) / before) * 1000) / 10;
}

// ---------------------------------------------------------------------------
// The panels. One zod schema for each: the TypeScript type, the runtime check
// and the JSON Schema in the tool's outputSchema all come from it.
// ---------------------------------------------------------------------------

const cell = z.union([z.string(), z.number(), z.null()]);
const kpi = z.object({ label: z.string(), value: z.number(), format: z.enum(["money", "count"]), previous: z.number().nullable(), change_percent: z.number().nullable() });
const bar = z.object({ label: z.string(), value: z.number(), detail: z.string().nullable() });
const column = z.object({ key: z.string(), label: z.string(), format: z.enum(["text", "money", "count"]) });

export const panelSchema = z.discriminatedUnion("type", [
  z.object({ kind: z.enum(PANEL_KINDS), type: z.literal("kpis"), title: z.string(), items: z.array(kpi), note: z.string().nullable() }),
  z.object({ kind: z.enum(PANEL_KINDS), type: z.literal("chart"), title: z.string(), bars: z.array(bar), format: z.enum(["money", "count"]) }),
  z.object({ kind: z.enum(PANEL_KINDS), type: z.literal("table"), title: z.string(), columns: z.array(column), rows: z.array(z.record(z.string(), cell)), more: z.number().int(), empty: z.string() }),
  z.object({
    kind: z.enum(PANEL_KINDS),
    type: z.literal("report"),
    title: z.string(),
    items: z.array(z.object({ heading: z.string(), status: z.string(), lines: z.array(z.string()) })),
    empty: z.string(),
  }),
]);
export type Panel = z.infer<typeof panelSchema>;

export const dashboardOutput = z.object({
  title: z.string(),
  period: z.object({ name: z.string(), label: z.string(), from: z.string().nullable(), to: z.string().nullable() }),
  currency: z.string(),
  panels: z.array(panelSchema),
});
export type Dashboard = z.infer<typeof dashboardOutput>;

/** What the dashboard reads outside Neon, handed in by the tool (so this file stays testable). */
export interface DashboardSources {
  orgId: string;
  userId: string;
  monthlyTarget: number;
  draft: () => Promise<{ customer: string | null; items: Array<{ product: string; quantity: number }>; expiresAt: string } | null>;
  imports: () => Promise<Array<{ import_id: string; status: string; total_rows: number; rows_done: number; rows_failed: number; rows_waiting: number; started_at: string }>>;
  reports: () => Promise<Array<{ run_id: string; status: string; stage: string; period_start: string; months: number; started_at: string; report: { totals?: { orders?: number; revenue?: number } } | null }>>;
}

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const num = (v: unknown) => Number(v ?? 0) || 0;

/** Number of whole or part months a period touches, for the monthly target. */
export function monthsIn(p: { from: string; to: string }): number {
  const [fy, fm] = p.from.split("-").map(Number);
  const [ty, tm] = p.to.split("-").map(Number);
  return (ty - fy) * 12 + (tm - fm) + 1;
}

/** One panel, read as the caller's company inside its transaction (`client`). */
export async function buildPanel(kind: PanelKind, client: TenantClient, period: DashboardPeriod, src: DashboardSources): Promise<Panel> {
  const { orgId } = src;
  switch (kind) {
    case "kpis": {
      const now = await salesSummary(client, orgId, "month", period.from, period.to, 1);
      const prev = previousPeriod(period);
      const before = prev ? await salesSummary(client, orgId, "month", prev.from, prev.to, 1) : null;
      const item = (label: string, value: number, was: number | undefined, format: "money" | "count") => ({
        label,
        value,
        format,
        previous: was ?? null,
        change_percent: was === undefined ? null : percentChange(value, was),
      });
      const items = [
        item("Revenue", now.totals.revenue, before?.totals.revenue, "money"),
        item("Orders", now.totals.orders, before?.totals.orders, "count"),
        item("Average order", now.totals.average_order_value, before?.totals.average_order_value, "money"),
      ];
      let note: string | null = prev ? `Compared with ${prev.from} to ${prev.to}.` : null;
      if (period.from && period.to && src.monthlyTarget > 0) {
        const target = src.monthlyTarget * monthsIn({ from: period.from, to: period.to });
        items.push({ label: "Revenue target", value: target, format: "money", previous: null, change_percent: percentChange(now.totals.revenue, target) });
        note = `${note ?? ""} Target = monthly target x ${monthsIn({ from: period.from, to: period.to })} month(s).`.trim();
      }
      return { kind, type: "kpis", title: "Key numbers", items, note };
    }
    case "trend":
    case "top_products":
    case "top_customers": {
      const group = kind === "trend" ? "month" : kind === "top_products" ? "product" : "customer";
      const s = await salesSummary(client, orgId, group, period.from, period.to, PANEL_ROWS);
      // A trend over a long period is cut to its LAST months, not its first.
      const groups = group === "month" ? s.groups.slice(-12) : s.groups.slice(0, PANEL_ROWS);
      const bars = groups.map((g: Row) => ({
        label: group === "customer" ? str(g.customer) : str(g[group]),
        value: num(g.revenue),
        detail: group === "product" ? `${num(g.units)} unit(s)` : `${num(g.orders)} order(s)`,
      }));
      const title = kind === "trend" ? "Revenue by month" : kind === "top_products" ? "Top products by revenue" : "Top customers by revenue";
      return { kind, type: "chart", title, bars, format: "money" };
    }
    case "orders": {
      const page = await listOrders(client, orgId, { from: period.from, to: period.to, customer: null, product: null }, PANEL_ROWS, null);
      return {
        kind,
        type: "table",
        title: "Latest orders",
        columns: [
          { key: "order_no", label: "Order", format: "text" },
          { key: "order_date", label: "Date", format: "text" },
          { key: "customer", label: "Customer", format: "text" },
          { key: "total", label: "Total", format: "money" },
        ],
        rows: page.orders.map((o) => ({ order_no: o.order_no, order_date: o.order_date, customer: o.customer, total: o.total })),
        more: Math.max(page.matching.orders - page.orders.length, 0),
        empty: "No orders in this period.",
      };
    }
    case "lapsed_customers": {
      const r = await answerQuestion(client, "lapsed_customers", { orgId, from: null, to: null, limit: PANEL_ROWS });
      return {
        kind,
        type: "table",
        title: "Customers with no order in 90 days",
        columns: [
          { key: "customer", label: "Customer", format: "text" },
          { key: "city", label: "City", format: "text" },
          { key: "last_order", label: "Last order", format: "text" },
          { key: "days_since_last_order", label: "Days", format: "count" },
        ],
        rows: r.rows.slice(0, PANEL_ROWS),
        more: 0,
        empty: "Every customer has ordered in the last 90 days.",
      };
    }
    case "draft": {
      const d = await src.draft();
      return {
        kind,
        type: "table",
        title: d?.customer ? `Your draft order for ${d.customer}` : "Your draft order",
        columns: [
          { key: "product", label: "Product", format: "text" },
          { key: "quantity", label: "Quantity", format: "count" },
        ],
        rows: (d?.items ?? []).slice(0, PANEL_ROWS).map((i) => ({ product: i.product, quantity: i.quantity })),
        more: Math.max((d?.items.length ?? 0) - PANEL_ROWS, 0),
        empty: "You have no draft order. Ask to add products to a draft to start one.",
      };
    }
    case "imports": {
      const list = await src.imports();
      return {
        kind,
        type: "report",
        title: "Your order imports",
        items: list.map((i) => ({
          heading: `Import started ${i.started_at.slice(0, 16).replace("T", " ")} UTC`,
          status: i.status,
          lines: [`${i.rows_done} of ${i.total_rows} row(s) written`, `${i.rows_failed} failed, ${i.rows_waiting} waiting`],
        })),
        empty: "You have not started any order imports in this company.",
      };
    }
    case "reports": {
      const runs = await src.reports();
      return {
        kind,
        type: "report",
        title: "Sales report runs",
        items: runs.map((r) => {
          const totals = r.report?.totals;
          const lines = [`Period from ${r.period_start}, ${r.months} month(s)`, `Stage: ${r.stage}`];
          if (totals) lines.push(`${num(totals.orders)} order(s), revenue ${num(totals.revenue).toFixed(2)}`);
          return { heading: `Run started ${r.started_at.slice(0, 16).replace("T", " ")} UTC`, status: r.status, lines };
        }),
        empty: "No sales report has been started in this company.",
      };
    }
  }
}

/** A short text version, for clients that show no widget and for the model. */
export function dashboardText(d: Dashboard): string {
  const out = [`${d.title} (${d.period.label}${d.period.from ? `, ${d.period.from} to ${d.period.to}` : ""}), amounts in ${d.currency}.`];
  for (const p of d.panels) {
    out.push(`\n${p.title}:`);
    if (p.type === "kpis") for (const k of p.items) out.push(`- ${k.label}: ${k.value}${k.change_percent === null ? "" : ` (${k.change_percent > 0 ? "+" : ""}${k.change_percent}%${k.label === "Revenue target" ? " vs target" : " vs previous"})`}`);
    if (p.type === "chart") out.push(...(p.bars.length ? p.bars.map((b) => `- ${quoteData(b.label)}: ${b.value} (${b.detail ?? ""})`) : ["(no sales)"]));
    if (p.type === "table") out.push(...(p.rows.length ? p.rows.map((r) => `- ${Object.values(r).map((v) => (typeof v === "string" ? quoteData(v) : String(v))).join(" | ")}`) : [p.empty]), ...(p.more ? [`... and ${p.more} more`] : []));
    if (p.type === "report") out.push(...(p.items.length ? p.items.map((i) => `- ${i.heading}: ${i.status}; ${i.lines.join("; ")}`) : [p.empty]));
  }
  out.push(`\n${DATA_NOTE}`);
  return out.join("\n");
}
