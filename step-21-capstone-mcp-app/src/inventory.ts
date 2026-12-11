import type { TenantClient } from "./db";
import { quoteData } from "./untrusted";

// ---------------------------------------------------------------------------
// Stockroom Inventory's business queries: products, stock, suppliers and
// purchase orders (db/migrations/003_inventory.sql).
//
// Every function runs inside forTenant (src/db.ts): the company is already set
// for the transaction, and row-level security is forced. Each query ALSO
// filters on org_id = $1, so a query is correct even if a policy were ever
// dropped (defence in depth; test/matrix.test.ts checks the policies alone).
//
// orgId and userId always come from the verified token (src/tenant.ts), never
// from tool input. Values travel as parameters ($1, $2...), never pasted into SQL.
// Stock on hand is never stored: it is the sum of a product's movements.
// ---------------------------------------------------------------------------

/** A problem with what the user asked for, in words the model can act on. Nothing was changed. */
export class InventoryInputError extends Error {}

export type StockStatus = "ok" | "low" | "out";

export interface StockRow {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  reorder_point: number;
  reorder_qty: number;
  status: StockStatus;
  supplier: string;
  unit_cost: number;
  stock_value: number;
}

export interface StockPage {
  rows: StockRow[];
  total: number;
  low: number;
  out: number;
}

export function statusOf(onHand: number, reorderPoint: number): StockStatus {
  if (onHand <= 0) return "out";
  return onHand <= reorderPoint ? "low" : "ok";
}

interface RawStock {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  reorder_point: number;
  reorder_qty: number;
  supplier: string;
  unit_cost: string;
}

function toStock(r: RawStock): StockRow {
  const cost = Number(r.unit_cost);
  return {
    sku: r.sku,
    name: r.name,
    unit: r.unit,
    on_hand: r.on_hand,
    reorder_point: r.reorder_point,
    reorder_qty: r.reorder_qty,
    status: statusOf(r.on_hand, r.reorder_point),
    supplier: r.supplier,
    unit_cost: cost,
    stock_value: Math.round(cost * Math.max(0, r.on_hand) * 100) / 100,
  };
}

const STOCK_SELECT = `
  SELECT s.sku, s.name, s.unit, s.on_hand, s.reorder_point, s.reorder_qty, s.unit_cost, sup.name AS supplier
  FROM stock_levels s
  JOIN suppliers sup ON sup.org_id = s.org_id AND sup.supplier_id = s.supplier_id
  WHERE s.org_id = $1`;

/** Escapes LIKE's wildcards, so a search for "50%" finds "50%" and not everything. */
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export interface StockFilters {
  search: string | null;
  only: "all" | "low" | "out";
  supplier: string | null;
}

/** One page of stock levels, lowest stock (relative to its reorder point) first. */
export async function listStock(client: TenantClient, orgId: string, filters: StockFilters, limit: number, offset: number): Promise<StockPage> {
  const params: unknown[] = [orgId];
  let where = "";
  if (filters.search) {
    params.push(likePattern(filters.search));
    where += ` AND (s.name ILIKE $${params.length} OR s.sku ILIKE $${params.length})`;
  }
  if (filters.supplier) {
    params.push(likePattern(filters.supplier));
    where += ` AND sup.name ILIKE $${params.length}`;
  }
  if (filters.only === "low") where += " AND s.on_hand <= s.reorder_point";
  if (filters.only === "out") where += " AND s.on_hand <= 0";

  const counts = (
    await client.query<{ total: number; low: number; out: number }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE x.on_hand <= x.reorder_point AND x.on_hand > 0)::int AS low,
              count(*) FILTER (WHERE x.on_hand <= 0)::int AS out
       FROM (${STOCK_SELECT}${where}) x`,
      params,
    )
  ).rows[0];
  params.push(limit, offset);
  const rows = (
    await client.query<RawStock>(
      `${STOCK_SELECT}${where}
       ORDER BY (s.on_hand::numeric / GREATEST(s.reorder_point, 1)) ASC, s.sku
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    )
  ).rows;
  return { rows: rows.map(toStock), total: counts.total, low: counts.low, out: counts.out };
}

export interface Movement {
  at: string;
  kind: string;
  quantity: number;
  reason: string;
  po_no: string | null;
}

export interface ProductDetail extends StockRow {
  supplier_lead_time_days: number;
  on_order: number;
  movements: Movement[];
}

/** One product by SKU, with what is already on order and its 10 latest movements. Null if not in this company. */
export async function getProduct(client: TenantClient, orgId: string, sku: string): Promise<ProductDetail | null> {
  const raw = (await client.query<RawStock & { product_id: number; lead: number }>(
    `SELECT s.product_id, s.sku, s.name, s.unit, s.on_hand, s.reorder_point, s.reorder_qty, s.unit_cost, sup.name AS supplier, sup.lead_time_days AS lead
     FROM stock_levels s JOIN suppliers sup ON sup.org_id = s.org_id AND sup.supplier_id = s.supplier_id
     WHERE s.org_id = $1 AND s.sku = $2`,
    [orgId, sku],
  )).rows[0];
  if (!raw) return null;
  const onOrder = (await client.query<{ qty: number }>(
    `SELECT COALESCE(SUM(l.quantity), 0)::int AS qty
     FROM purchase_order_lines l JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
     WHERE l.org_id = $1 AND l.product_id = $2 AND o.status IN ('pending_approval', 'approved')`,
    [orgId, raw.product_id],
  )).rows[0].qty;
  const movements = (await client.query<Movement>(
    `SELECT to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS at, m.kind, m.quantity, m.reason, o.po_no
     FROM stock_movements m LEFT JOIN purchase_orders o ON o.org_id = m.org_id AND o.po_id = m.po_id
     WHERE m.org_id = $1 AND m.product_id = $2
     ORDER BY m.created_at DESC, m.movement_id DESC LIMIT 10`,
    [orgId, raw.product_id],
  )).rows;
  return { ...toStock(raw), supplier_lead_time_days: raw.lead, on_order: onOrder, movements };
}

export interface Supplier {
  name: string;
  email: string;
  lead_time_days: number;
  payment_terms: string;
  notes: string;
  products: number;
  low_products: number;
}

export async function listSuppliers(client: TenantClient, orgId: string): Promise<Supplier[]> {
  return (await client.query<Supplier>(
    `SELECT sup.name, sup.email, sup.lead_time_days, sup.payment_terms, sup.notes,
            count(s.product_id)::int AS products,
            count(s.product_id) FILTER (WHERE s.on_hand <= s.reorder_point)::int AS low_products
     FROM suppliers sup
     LEFT JOIN stock_levels s ON s.org_id = sup.org_id AND s.supplier_id = sup.supplier_id
     WHERE sup.org_id = $1
     GROUP BY sup.org_id, sup.supplier_id
     ORDER BY sup.name`,
    [orgId],
  )).rows;
}

// ---------------------------------------------------------------------------
// Purchase orders
// ---------------------------------------------------------------------------

export const PO_STATUSES = ["pending_approval", "approved", "received", "cancelled"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

export interface PoSummary {
  po_no: string;
  supplier: string;
  status: PoStatus;
  lines: number;
  total: number;
  created_at: string;
}

export interface PoLine {
  sku: string;
  name: string;
  quantity: number;
  unit_cost: number;
  line_total: number;
}

export interface PoDetail extends PoSummary {
  note: string;
  created_by_you: boolean;
  approved_at: string | null;
  received_at: string | null;
  cancelled_at: string | null;
  supplier_lead_time_days: number;
  expected_by: string | null;
  items: PoLine[];
}

const PO_SUMMARY_SELECT = `
  SELECT o.po_no, sup.name AS supplier, o.status,
         count(l.product_id)::int AS lines,
         COALESCE(SUM(l.quantity * l.unit_cost), 0)::float8 AS total,
         to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS created_at
  FROM purchase_orders o
  JOIN suppliers sup ON sup.org_id = o.org_id AND sup.supplier_id = o.supplier_id
  LEFT JOIN purchase_order_lines l ON l.org_id = o.org_id AND l.po_id = o.po_id
  WHERE o.org_id = $1`;

export async function listPurchaseOrders(client: TenantClient, orgId: string, status: PoStatus | "open" | "all", limit: number): Promise<PoSummary[]> {
  const params: unknown[] = [orgId];
  let where = "";
  if (status === "open") where = " AND o.status IN ('pending_approval', 'approved')";
  else if (status !== "all") {
    params.push(status);
    where = ` AND o.status = $${params.length}`;
  }
  params.push(limit);
  return (await client.query<PoSummary>(
    `${PO_SUMMARY_SELECT}${where} GROUP BY o.org_id, o.po_id, sup.name ORDER BY o.created_at DESC, o.po_id DESC LIMIT $${params.length}`,
    params,
  )).rows;
}

/** One purchase order with its lines. Null if it does not exist IN THIS COMPANY (same answer either way). */
export async function getPurchaseOrder(client: TenantClient, orgId: string, userId: string, poNo: string): Promise<PoDetail | null> {
  const head = (await client.query<PoSummary & { po_id: number; note: string; created_by: string; approved_at: string | null; received_at: string | null; cancelled_at: string | null; lead: number; created_ts: Date }>(
    `SELECT o.po_id, o.po_no, sup.name AS supplier, o.status, o.note, o.created_by, sup.lead_time_days AS lead, o.created_at AS created_ts,
            to_char(o.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS created_at,
            to_char(o.approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS approved_at,
            to_char(o.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS received_at,
            to_char(o.cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS cancelled_at
     FROM purchase_orders o JOIN suppliers sup ON sup.org_id = o.org_id AND sup.supplier_id = o.supplier_id
     WHERE o.org_id = $1 AND o.po_no = $2`,
    [orgId, poNo],
  )).rows[0];
  if (!head) return null;
  const items = (await client.query<{ sku: string; name: string; quantity: number; unit_cost: string }>(
    `SELECT p.sku, p.name, l.quantity, l.unit_cost
     FROM purchase_order_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
     WHERE l.org_id = $1 AND l.po_id = $2 ORDER BY p.sku`,
    [orgId, head.po_id],
  )).rows.map((l) => ({ sku: l.sku, name: l.name, quantity: l.quantity, unit_cost: Number(l.unit_cost), line_total: Math.round(l.quantity * Number(l.unit_cost) * 100) / 100 }));
  const total = Math.round(items.reduce((n, l) => n + l.line_total, 0) * 100) / 100;
  // Expected delivery: approval date plus the supplier's lead time.
  const approvedOn = head.approved_at ? new Date(`${head.approved_at}T00:00:00Z`) : null;
  const expected = approvedOn && head.status === "approved" ? new Date(approvedOn.getTime() + head.lead * 86_400_000).toISOString().slice(0, 10) : null;
  return {
    po_no: head.po_no,
    supplier: head.supplier,
    status: head.status,
    lines: items.length,
    total,
    created_at: head.created_at,
    note: head.note,
    created_by_you: head.created_by === userId,
    approved_at: head.approved_at,
    received_at: head.received_at,
    cancelled_at: head.cancelled_at,
    supplier_lead_time_days: head.lead,
    expected_by: expected,
    items,
  };
}

export interface NewPoLine {
  sku: string;
  quantity: number;
}

export interface NewPo {
  supplier: string;
  lines: NewPoLine[];
  note: string;
  /** The UserState draft it came from, if any: a repeat of the same draft returns the same order. */
  draftId?: string;
}

export interface CreatedPo {
  po_no: string;
  status: PoStatus;
  total: number;
  /** True when this draft had already been submitted: nothing new was created. */
  existing: boolean;
}

/**
 * Creates a purchase order in ONE transaction (the caller's forTenant).
 * The supplier and every SKU must exist in THIS company; the unit cost comes
 * from the catalog, never from the caller. Orders below the company's
 * approval threshold are approved at once; the rest wait for a manager.
 */
export async function createPurchaseOrder(client: TenantClient, orgId: string, userId: string, input: NewPo, approvalThreshold: number): Promise<CreatedPo> {
  if (input.draftId) {
    const seen = (await client.query<{ po_no: string }>("SELECT po_no FROM purchase_orders WHERE org_id = $1 AND draft_id = $2", [orgId, input.draftId])).rows[0];
    if (seen) {
      const detail = await getPurchaseOrder(client, orgId, userId, seen.po_no);
      return { po_no: seen.po_no, status: detail?.status ?? "pending_approval", total: detail?.total ?? 0, existing: true };
    }
  }
  const supplier = (await client.query<{ supplier_id: number; name: string }>(
    "SELECT supplier_id, name FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)",
    [orgId, input.supplier],
  )).rows[0];
  if (!supplier) throw new InventoryInputError(`No supplier named ${quoteData(input.supplier, 60)} in your company. Check the name with list_suppliers. Nothing was created.`);

  const skus = input.lines.map((l) => l.sku.toUpperCase());
  if (new Set(skus).size !== skus.length) throw new InventoryInputError("The same SKU appears twice. Put each product on one line with the total quantity. Nothing was created.");
  const products = (await client.query<{ product_id: number; sku: string; unit_cost: string }>(
    "SELECT product_id, sku, unit_cost FROM products WHERE org_id = $1 AND sku = ANY($2::text[])",
    [orgId, skus],
  )).rows;
  const missing = skus.filter((s) => !products.some((p) => p.sku === s));
  if (missing.length) throw new InventoryInputError(`Unknown SKU(s) in your company: ${missing.join(", ")}. Check them with list_stock. Nothing was created.`);

  const total = Math.round(input.lines.reduce((n, l) => n + l.quantity * Number(products.find((p) => p.sku === l.sku.toUpperCase())?.unit_cost ?? 0), 0) * 100) / 100;
  const status: PoStatus = total >= approvalThreshold ? "pending_approval" : "approved";

  // Numbers are per company (PO-1001, PO-1002...). The advisory lock lasts for
  // this transaction and is keyed by the company, so two orders created at the
  // same moment in one company never get the same number, and companies never
  // wait for each other.
  await client.query("SELECT pg_advisory_xact_lock(hashtext('po_no:' || $1))", [orgId]);
  const next = (await client.query<{ n: number }>(
    "SELECT COALESCE(MAX(substring(po_no FROM 4)::int), 1000) + 1 AS n FROM purchase_orders WHERE org_id = $1",
    [orgId],
  )).rows[0].n;
  const poNo = `PO-${next}`;
  const poId = (await client.query<{ po_id: number }>(
    `INSERT INTO purchase_orders (org_id, po_no, supplier_id, status, note, created_by, draft_id, approved_by, approved_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $4 = 'approved' THEN $6 END, CASE WHEN $4 = 'approved' THEN now() END)
     RETURNING po_id`,
    [orgId, poNo, supplier.supplier_id, status, input.note, userId, input.draftId ?? null],
  )).rows[0].po_id;
  for (const line of input.lines) {
    const product = products.find((p) => p.sku === line.sku.toUpperCase());
    await client.query(
      "INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5)",
      [orgId, poId, product?.product_id, line.quantity, product?.unit_cost],
    );
  }
  return { po_no: poNo, status, total, existing: false };
}

type Transition = { ok: true; po: PoDetail } | { ok: false; message: string };

async function lockPo(client: TenantClient, orgId: string, poNo: string) {
  return (await client.query<{ po_id: number; status: PoStatus; created_by: string }>(
    "SELECT po_id, status, created_by FROM purchase_orders WHERE org_id = $1 AND po_no = $2 FOR UPDATE",
    [orgId, poNo],
  )).rows[0];
}

const notFound = (poNo: string): Transition => ({ ok: false, message: `Purchase order ${poNo} was not found. Check the number with list_purchase_orders. Nothing was changed.` });

/** pending_approval -> approved. The caller has checked the role (manager = admin). */
export async function approvePurchaseOrder(client: TenantClient, orgId: string, userId: string, poNo: string): Promise<Transition> {
  const po = await lockPo(client, orgId, poNo);
  if (!po) return notFound(poNo);
  if (po.status !== "pending_approval") return { ok: false, message: `${poNo} is ${po.status.replace("_", " ")}, so there is nothing to approve. Nothing was changed.` };
  await client.query("UPDATE purchase_orders SET status = 'approved', approved_by = $3, approved_at = now() WHERE org_id = $1 AND po_id = $2", [orgId, po.po_id, userId]);
  return { ok: true, po: (await getPurchaseOrder(client, orgId, userId, poNo)) as PoDetail };
}

/**
 * approved -> received, and one receipt movement per line, in the same
 * transaction. The unique index on receipts means a second receive can never
 * add the stock twice, even if two calls race.
 */
export async function receivePurchaseOrder(client: TenantClient, orgId: string, userId: string, poNo: string): Promise<Transition> {
  const po = await lockPo(client, orgId, poNo);
  if (!po) return notFound(poNo);
  if (po.status === "received") return { ok: false, message: `${poNo} was already received; its stock was added then. Nothing was changed.` };
  if (po.status !== "approved") return { ok: false, message: `${poNo} is ${po.status.replace("_", " ")}. Only an approved order can be received${po.status === "pending_approval" ? ": a manager must approve it first" : ""}. Nothing was changed.` };
  await client.query(
    `INSERT INTO stock_movements (org_id, product_id, quantity, kind, reason, po_id, created_by)
     SELECT org_id, product_id, quantity, 'receipt', $3, po_id, $4 FROM purchase_order_lines WHERE org_id = $1 AND po_id = $2`,
    [orgId, po.po_id, `received ${poNo}`, userId],
  );
  await client.query("UPDATE purchase_orders SET status = 'received', received_by = $3, received_at = now() WHERE org_id = $1 AND po_id = $2", [orgId, po.po_id, userId]);
  return { ok: true, po: (await getPurchaseOrder(client, orgId, userId, poNo)) as PoDetail };
}

/** pending_approval or approved -> cancelled. Managers may cancel any; staff only their own. */
export async function cancelPurchaseOrder(client: TenantClient, orgId: string, userId: string, isManager: boolean, poNo: string): Promise<Transition> {
  const po = await lockPo(client, orgId, poNo);
  if (!po) return notFound(poNo);
  if (!isManager && po.created_by !== userId) return { ok: false, message: `403 Forbidden: staff can cancel only purchase orders they created, and ${poNo} was created by someone else. Ask a manager. Nothing was changed.` };
  if (po.status === "received" || po.status === "cancelled") return { ok: false, message: `${poNo} is already ${po.status}, so it can't be cancelled. Nothing was changed.` };
  await client.query("UPDATE purchase_orders SET status = 'cancelled', cancelled_by = $3, cancelled_at = now() WHERE org_id = $1 AND po_id = $2", [orgId, po.po_id, userId]);
  return { ok: true, po: (await getPurchaseOrder(client, orgId, userId, poNo)) as PoDetail };
}

// ---------------------------------------------------------------------------
// Stock changes and reorder rules
// ---------------------------------------------------------------------------

export const ADJUST_REASONS = ["stock_count", "damaged", "lost", "found", "sale", "returned"] as const;
export type AdjustReason = (typeof ADJUST_REASONS)[number];

/** Records a stock change. Refuses one that would take stock below zero. */
export async function recordAdjustment(client: TenantClient, orgId: string, userId: string, sku: string, change: number, reason: AdjustReason, note: string): Promise<{ sku: string; name: string; before: number; after: number; status: StockStatus }> {
  const product = (await client.query<{ product_id: number; name: string; reorder_point: number }>(
    "SELECT product_id, name, reorder_point FROM products WHERE org_id = $1 AND sku = $2 FOR UPDATE",
    [orgId, sku],
  )).rows[0];
  if (!product) throw new InventoryInputError(`No product with SKU ${sku} in your company. Check it with list_stock. Nothing was changed.`);
  const before = (await client.query<{ on_hand: number }>("SELECT on_hand FROM stock_levels WHERE org_id = $1 AND product_id = $2", [orgId, product.product_id])).rows[0].on_hand;
  const after = before + change;
  if (after < 0) throw new InventoryInputError(`${sku} has ${before} on hand, so it can't go down by ${-change}. Count it again, or record a smaller change. Nothing was changed.`);
  await client.query(
    "INSERT INTO stock_movements (org_id, product_id, quantity, kind, reason, created_by) VALUES ($1, $2, $3, $4, $5, $6)",
    [orgId, product.product_id, change, reason === "sale" ? "sale" : "adjustment", note ? `${reason}: ${note}` : reason, userId],
  );
  return { sku, name: product.name, before, after, status: statusOf(after, product.reorder_point) };
}

export async function setReorderRule(client: TenantClient, orgId: string, sku: string, reorderPoint: number, reorderQty: number): Promise<{ sku: string; name: string } | null> {
  return (await client.query<{ sku: string; name: string }>(
    "UPDATE products SET reorder_point = $3, reorder_qty = $4 WHERE org_id = $1 AND sku = $2 RETURNING sku, name",
    [orgId, sku, reorderPoint, reorderQty],
  )).rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// The reorder form and the dashboard
// ---------------------------------------------------------------------------

export interface Suggestion {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  reorder_point: number;
  on_order: number;
  suggested_qty: number;
  unit_cost: number;
}

export interface SupplierSuggestions {
  supplier: string;
  lead_time_days: number;
  items: Suggestion[];
}

/**
 * What to reorder: every low or out-of-stock product that is not already
 * covered by an open purchase order, grouped by its supplier. The suggested
 * quantity is the product's reorder quantity minus what is already on order.
 */
export async function reorderSuggestions(client: TenantClient, orgId: string): Promise<SupplierSuggestions[]> {
  const rows = (await client.query<Suggestion & { supplier: string; lead: number; unit_cost: string }>(
    `WITH on_order AS (
       SELECT l.product_id, SUM(l.quantity)::int AS qty
       FROM purchase_order_lines l JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
       WHERE l.org_id = $1 AND o.status IN ('pending_approval', 'approved')
       GROUP BY l.product_id)
     SELECT s.sku, s.name, s.unit, s.on_hand, s.reorder_point, COALESCE(oo.qty, 0) AS on_order,
            GREATEST(s.reorder_qty - COALESCE(oo.qty, 0), 0) AS suggested_qty, s.unit_cost,
            sup.name AS supplier, sup.lead_time_days AS lead
     FROM stock_levels s
     JOIN suppliers sup ON sup.org_id = s.org_id AND sup.supplier_id = s.supplier_id
     LEFT JOIN on_order oo ON oo.product_id = s.product_id
     WHERE s.org_id = $1 AND s.on_hand + COALESCE(oo.qty, 0) <= s.reorder_point
     ORDER BY sup.name, s.sku`,
    [orgId],
  )).rows;
  const groups = new Map<string, SupplierSuggestions>();
  for (const r of rows) {
    const g = groups.get(r.supplier) ?? { supplier: r.supplier, lead_time_days: r.lead, items: [] };
    g.items.push({ sku: r.sku, name: r.name, unit: r.unit, on_hand: r.on_hand, reorder_point: r.reorder_point, on_order: r.on_order, suggested_qty: r.suggested_qty, unit_cost: Number(r.unit_cost) });
    groups.set(r.supplier, g);
  }
  return [...groups.values()];
}

export interface InventoryKpis {
  stock_value: number;
  products: number;
  low: number;
  out: number;
  open_pos: number;
  open_po_value: number;
  awaiting_approval: number;
}

export async function inventoryKpis(client: TenantClient, orgId: string): Promise<InventoryKpis> {
  const stock = (await client.query<{ value: number; products: number; low: number; out: number }>(
    `SELECT COALESCE(SUM(GREATEST(on_hand, 0) * unit_cost), 0)::float8 AS value, count(*)::int AS products,
            count(*) FILTER (WHERE on_hand <= reorder_point AND on_hand > 0)::int AS low,
            count(*) FILTER (WHERE on_hand <= 0)::int AS out
     FROM stock_levels WHERE org_id = $1`,
    [orgId],
  )).rows[0];
  const po = (await client.query<{ open: number; value: number; waiting: number }>(
    `SELECT count(DISTINCT o.po_id)::int AS open, COALESCE(SUM(l.quantity * l.unit_cost), 0)::float8 AS value,
            count(DISTINCT o.po_id) FILTER (WHERE o.status = 'pending_approval')::int AS waiting
     FROM purchase_orders o LEFT JOIN purchase_order_lines l ON l.org_id = o.org_id AND l.po_id = o.po_id
     WHERE o.org_id = $1 AND o.status IN ('pending_approval', 'approved')`,
    [orgId],
  )).rows[0];
  return {
    stock_value: Math.round(stock.value * 100) / 100,
    products: stock.products,
    low: stock.low,
    out: stock.out,
    open_pos: po.open,
    open_po_value: Math.round(po.value * 100) / 100,
    awaiting_approval: po.waiting,
  };
}

export interface RecentMovement extends Movement {
  sku: string;
  name: string;
}

export async function recentMovements(client: TenantClient, orgId: string, limit: number): Promise<RecentMovement[]> {
  return (await client.query<RecentMovement>(
    `SELECT to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS at, p.sku, p.name, m.kind, m.quantity, m.reason, o.po_no
     FROM stock_movements m
     JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id
     LEFT JOIN purchase_orders o ON o.org_id = m.org_id AND o.po_id = m.po_id
     WHERE m.org_id = $1
     ORDER BY m.created_at DESC, m.movement_id DESC LIMIT $2`,
    [orgId, limit],
  )).rows;
}

/** Names for the draft tools: does this supplier and do these SKUs exist in this company? */
export async function checkDraftParts(client: TenantClient, orgId: string, supplier: string | null, skus: string[]): Promise<{ supplier: string | null; missingSupplier: boolean; missing: string[]; products: Array<{ sku: string; name: string; unit_cost: number }> }> {
  let name: string | null = null;
  let missingSupplier = false;
  if (supplier) {
    name = (await client.query<{ name: string }>("SELECT name FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)", [orgId, supplier])).rows[0]?.name ?? null;
    missingSupplier = name === null;
  }
  const products = skus.length
    ? (await client.query<{ sku: string; name: string; unit_cost: string }>("SELECT sku, name, unit_cost FROM products WHERE org_id = $1 AND sku = ANY($2::text[])", [orgId, skus])).rows.map((p) => ({ sku: p.sku, name: p.name, unit_cost: Number(p.unit_cost) }))
    : [];
  return { supplier: name, missingSupplier, missing: skus.filter((s) => !products.some((p) => p.sku === s)), products };
}
