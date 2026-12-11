import { z } from "zod";
import type { TenantClient } from "./db";
import { inventoryKpis, listPurchaseOrders, listStock, recentMovements } from "./inventory";
import type { Draft } from "./user-state";

// ---------------------------------------------------------------------------
// The intent-driven inventory dashboard (generative UI, step 19). The model
// turns the user's request into 1 to 4 panels from this FIXED list; the
// server fills each one with this company's live data, and the widget
// (widgets/inventory-dashboard) draws it with the shared components. The
// model never writes HTML or chooses a query: it only picks panel names.
// ---------------------------------------------------------------------------

export const PANEL_KINDS = ["kpis", "low_stock", "open_purchase_orders", "awaiting_approval", "recent_movements", "draft"] as const;
export type PanelKind = (typeof PANEL_KINDS)[number];
export const MAX_PANELS = 4;

const columnSchema = z.object({ key: z.string(), label: z.string(), format: z.enum(["money", "count", "text"]) });
const kpiSchema = z.object({ label: z.string(), value: z.number(), format: z.enum(["money", "count"]), previous: z.null(), change_percent: z.null() });

export const panelSchema = z.object({
  kind: z.enum(PANEL_KINDS),
  title: z.string(),
  view: z.enum(["kpis", "table"]),
  kpis: z.array(kpiSchema).optional(),
  columns: z.array(columnSchema).optional(),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))).optional(),
  empty: z.string(),
  summary: z.string().describe("One line a client without screens can read instead of the panel."),
});
export type DashboardPanel = z.infer<typeof panelSchema>;

export const dashboardOutput = z.object({
  title: z.string(),
  currency: z.string(),
  panels: z.array(panelSchema),
});
export type Dashboard = z.infer<typeof dashboardOutput>;

const kpi = (label: string, value: number, format: "money" | "count") => ({ label, value, format, previous: null, change_percent: null });

/** Builds ONE panel inside the caller's read-only transaction. */
export async function buildPanel(kind: PanelKind, client: TenantClient, orgId: string, draft: Draft | null): Promise<DashboardPanel> {
  if (kind === "kpis") {
    const k = await inventoryKpis(client, orgId);
    return {
      kind,
      title: "Stock at a glance",
      view: "kpis",
      kpis: [kpi("Stock value", k.stock_value, "money"), kpi("Low stock", k.low, "count"), kpi("Out of stock", k.out, "count"), kpi("Open purchase orders", k.open_pos, "count"), kpi("Waiting for approval", k.awaiting_approval, "count")],
      empty: "",
      summary: `Stock value ${k.stock_value} across ${k.products} products; ${k.low} low and ${k.out} out of stock; ${k.open_pos} open purchase orders worth ${k.open_po_value}, ${k.awaiting_approval} waiting for approval.`,
    };
  }
  if (kind === "low_stock") {
    const page = await listStock(client, orgId, { search: null, only: "low", supplier: null }, 10, 0);
    return {
      kind,
      title: "Low and out of stock",
      view: "table",
      columns: [
        { key: "sku", label: "SKU", format: "text" },
        { key: "name", label: "Product", format: "text" },
        { key: "on_hand", label: "On hand", format: "count" },
        { key: "reorder_point", label: "Reorder at", format: "count" },
        { key: "supplier", label: "Supplier", format: "text" },
      ],
      rows: page.rows.map((r) => ({ sku: r.sku, name: r.name, on_hand: r.on_hand, reorder_point: r.reorder_point, supplier: r.supplier })),
      empty: "Nothing is low. Every product is above its reorder point.",
      summary: page.rows.length ? `Low or out: ${page.rows.map((r) => `${r.sku} (${r.on_hand})`).join(", ")}.` : "Nothing is low.",
    };
  }
  if (kind === "open_purchase_orders" || kind === "awaiting_approval") {
    const pos = await listPurchaseOrders(client, orgId, kind === "open_purchase_orders" ? "open" : "pending_approval", 10);
    return {
      kind,
      title: kind === "open_purchase_orders" ? "Open purchase orders" : "Waiting for a manager's approval",
      view: "table",
      columns: [
        { key: "po_no", label: "PO", format: "text" },
        { key: "supplier", label: "Supplier", format: "text" },
        { key: "status", label: "Status", format: "text" },
        { key: "total", label: "Total", format: "money" },
        { key: "created_at", label: "Created", format: "text" },
      ],
      rows: pos.map((p) => ({ po_no: p.po_no, supplier: p.supplier, status: p.status.replace("_", " "), total: p.total, created_at: p.created_at })),
      empty: kind === "open_purchase_orders" ? "No open purchase orders." : "Nothing is waiting for approval.",
      summary: pos.length ? pos.map((p) => `${p.po_no} ${p.supplier} ${p.status} ${p.total}`).join("; ") : "None.",
    };
  }
  if (kind === "recent_movements") {
    const moves = await recentMovements(client, orgId, 10);
    return {
      kind,
      title: "Latest stock movements",
      view: "table",
      columns: [
        { key: "at", label: "When (UTC)", format: "text" },
        { key: "sku", label: "SKU", format: "text" },
        { key: "kind", label: "Kind", format: "text" },
        { key: "quantity", label: "Change", format: "count" },
        { key: "reason", label: "Reason", format: "text" },
      ],
      rows: moves.map((m) => ({ at: m.at, sku: m.sku, kind: m.kind, quantity: m.quantity, reason: m.reason })),
      empty: "No stock movements yet.",
      summary: moves.map((m) => `${m.at} ${m.sku} ${m.quantity > 0 ? "+" : ""}${m.quantity}`).join("; ") || "None.",
    };
  }
  // kind === "draft": the user's own purchase-order draft, from their Durable Object.
  return {
    kind,
    title: draft ? `Your draft purchase order${draft.supplier ? ` for ${draft.supplier}` : ""}` : "Your draft purchase order",
    view: "table",
    columns: [
      { key: "sku", label: "SKU", format: "text" },
      { key: "quantity", label: "Quantity", format: "count" },
    ],
    rows: draft ? draft.items.map((i) => ({ sku: i.sku, quantity: i.quantity })) : [],
    empty: "You have no draft. Start one with add_to_po_draft.",
    summary: draft ? `Draft for ${draft.supplier ?? "(no supplier yet)"}: ${draft.items.map((i) => `${i.sku} x${i.quantity}`).join(", ") || "no lines"}.` : "No draft.",
  };
}

export function dashboardText(d: Dashboard): string {
  return [`${d.title} (amounts in ${d.currency}):`, ...d.panels.map((p) => `- ${p.title}: ${p.summary}`)].join("\n");
}
