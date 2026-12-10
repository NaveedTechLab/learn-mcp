import { quoteData } from "./untrusted";
import type { TenantClient } from "./db";
import { type OrderEventsOptions, recordOrderEvents } from "./events";
import { answerQuestion, type Row } from "./sales";

// ---------------------------------------------------------------------------
// The SQL behind list_orders, get_order, get_sales_summary and create_order.
// Same rules as src/sales.ts: every statement is written here, values travel
// as parameters, and $1 is ALWAYS the caller's company from the verified
// token. Every query also filters on org_id itself, even though row-level
// security would hide other companies' rows anyway: two locks, and
// test/query-check.test.ts proves the first one is there.
//
// These functions take a client that forTenant() (src/db.ts) has already put
// inside the company's transaction.
// ---------------------------------------------------------------------------

/** A problem with the caller's input that they can fix. Its message is shown to the model. */
export class OrderInputError extends Error {
  /**
   * The problem in a few words, without the hints meant for a chat reply
   * (step 12: an import records it per CSV line, so it must stay short).
   */
  readonly reason: string;
  constructor(message: string, reason?: string) {
    super(message);
    this.reason = reason ?? message;
  }
}

/** Escapes LIKE wildcards so a customer called "100%" matches only itself. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** One day after an ISO date, so an inclusive "to" date becomes an exclusive bound. */
export function dayAfter(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// list_orders: keyset (cursor) pagination
// ---------------------------------------------------------------------------

export interface OrderFilters {
  from: string | null; // inclusive, YYYY-MM-DD
  to: string | null; // inclusive, YYYY-MM-DD
  customer: string | null; // part of the customer's name or email
  product: string | null; // part of a product name on the order
}

/** Where the next page starts: just after the last order of this page. */
export interface OrderCursor {
  date: string;
  id: number;
}

export interface OrderSummaryRow {
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  total: number;
}

// The orders matching the filters, newest first. $1 company, $2/$3 dates,
// $4 customer pattern, $5 product pattern.
const FILTERED_ORDERS = `filtered AS (
  SELECT o.order_id, o.order_no, o.order_date, cu.name AS customer, cu.city,
         count(oi.product_id)::int AS lines,
         round(coalesce(sum(oi.quantity * oi.unit_price), 0), 2)::float8 AS total
  FROM orders o
    JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date < $3::date)
    AND ($4::text IS NULL OR cu.name ILIKE $4 OR cu.email ILIKE $4)
    AND ($5::text IS NULL OR EXISTS (
      SELECT 1
      FROM order_items pi
        JOIN products p ON p.org_id = pi.org_id AND p.product_id = pi.product_id
      WHERE pi.org_id = o.org_id AND pi.order_id = o.order_id AND p.name ILIKE $5))
  GROUP BY o.order_id, o.order_no, o.order_date, cu.name, cu.city
)`;

export const LIST_ORDERS_SQL = `WITH ${FILTERED_ORDERS}
SELECT order_id, order_no, to_char(order_date, 'YYYY-MM-DD') AS order_date, customer, city, lines, total
FROM filtered
WHERE $6::date IS NULL OR (order_date, order_id) < ($6::date, $7::int)
ORDER BY order_date DESC, order_id DESC
LIMIT $8`;

export const COUNT_ORDERS_SQL = `WITH ${FILTERED_ORDERS}
SELECT count(*)::int AS orders, round(coalesce(sum(total), 0)::numeric, 2)::float8 AS revenue
FROM filtered`;

export interface OrderPage {
  orders: OrderSummaryRow[];
  next: OrderCursor | null;
  matching: { orders: number; revenue: number };
}

export async function listOrders(client: TenantClient, orgId: string, filters: OrderFilters, pageSize: number, cursor: OrderCursor | null): Promise<OrderPage> {
  const base = [
    orgId,
    filters.from,
    filters.to ? dayAfter(filters.to) : null,
    filters.customer ? likePattern(filters.customer) : null,
    filters.product ? likePattern(filters.product) : null,
  ];
  // One row more than the page: if it comes back, there is a next page.
  const page = await client.query<OrderSummaryRow & { order_id: number }>(LIST_ORDERS_SQL, [...base, cursor?.date ?? null, cursor?.id ?? null, pageSize + 1]);
  const totals = await client.query<{ orders: number; revenue: number }>(COUNT_ORDERS_SQL, base);
  const rows = page.rows.slice(0, pageSize);
  const last = rows.at(-1);
  return {
    orders: rows.map(({ order_id: _id, ...rest }) => rest),
    next: page.rows.length > pageSize && last ? { date: last.order_date, id: last.order_id } : null,
    matching: totals.rows[0],
  };
}

// ---------------------------------------------------------------------------
// get_order
// ---------------------------------------------------------------------------

export const GET_ORDER_SQL = `SELECT o.order_id, o.order_no, to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
       cu.name AS customer, cu.city, o.created_by IS NOT NULL AS created_in_chat
FROM orders o
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
WHERE o.org_id = $1 AND o.order_no = $2`;

export const ORDER_LINES_SQL = `SELECT p.name AS product, oi.quantity, oi.unit_price::float8 AS unit_price,
       round(oi.quantity * oi.unit_price, 2)::float8 AS line_total
FROM order_items oi
  JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
WHERE oi.org_id = $1 AND oi.order_id = $2
ORDER BY p.name`;

export interface OrderLine {
  product: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}

export interface OrderDetail {
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  created_in_chat: boolean;
  lines: OrderLine[];
  total: number;
}

/** Returns null when there is no such order IN THIS COMPANY: the caller can't tell "missing" from "someone else's". */
export async function getOrder(client: TenantClient, orgId: string, orderNo: string): Promise<OrderDetail | null> {
  const header = await client.query<Omit<OrderDetail, "lines" | "total"> & { order_id: number }>(GET_ORDER_SQL, [orgId, orderNo]);
  const order = header.rows[0];
  if (!order) return null;
  const lines = await client.query<OrderLine>(ORDER_LINES_SQL, [orgId, order.order_id]);
  const { order_id: _id, ...rest } = order;
  return { ...rest, lines: lines.rows, total: roundMoney(lines.rows.reduce((n, l) => n + l.line_total, 0)) };
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

// ---------------------------------------------------------------------------
// get_sales_summary: reuses answer_business_question's reviewed queries
// ---------------------------------------------------------------------------

export type SummaryGroup = "month" | "product" | "customer";
const QUESTION_FOR_GROUP = { month: "monthly_revenue", product: "top_products", customer: "best_customers" } as const;

export interface SalesSummary {
  totals: { orders: number; revenue: number; average_order_value: number };
  groups: Row[];
}

export async function salesSummary(client: TenantClient, orgId: string, groupBy: SummaryGroup, from: string | null, to: string | null, limit: number): Promise<SalesSummary> {
  const args = { orgId, from, to: to ? dayAfter(to) : null, limit };
  const totals = await answerQuestion(client, "average_order_value", args);
  const groups = await answerQuestion(client, QUESTION_FOR_GROUP[groupBy], args);
  const t = totals.rows[0] ?? {};
  return {
    totals: { orders: Number(t.orders ?? 0), revenue: Number(t.revenue ?? 0), average_order_value: Number(t.average_order_value ?? 0) },
    groups: groups.rows,
  };
}

// ---------------------------------------------------------------------------
// create_order: one transaction (the caller's forTenant transaction)
// ---------------------------------------------------------------------------

export interface NewOrder {
  customer: string; // exact name or email
  items: Array<{ product: string; quantity: number }>; // exact product names, no repeats
  orderDate: string; // YYYY-MM-DD
  /**
   * Set by submit_draft (step 11): the draft this order comes from. Stored
   * with the order (unique per company), so submitting the same draft again
   * returns the order already saved instead of creating a second one.
   */
  draftId?: string;
  /**
   * Set by the import consumer (step 12): the import and CSV line this order
   * comes from. Unique per company (migration 013), so a batch delivered twice
   * never makes a second order for the same line.
   */
  importKey?: { importId: string; row: number };
  /**
   * Step 15: write this order's events to the outbox (order.created, and
   * sales.threshold_reached if it takes the month over the target) in the
   * SAME transaction, so a rolled-back order never has an event. Left out,
   * no events are written.
   */
  events?: OrderEventsOptions;
}

/** An order as createOrder returns it: new, or (for a draft sent twice) the one already saved. */
export type CreatedOrder = OrderDetail & { already_submitted: boolean };

export const FIND_CUSTOMER_SQL = `SELECT customer_id, name, city FROM customers
WHERE org_id = $1 AND (lower(email) = lower($2) OR lower(name) = lower($2))
ORDER BY customer_id`;

export const SUGGEST_CUSTOMERS_SQL = `SELECT name FROM customers
WHERE org_id = $1 AND (name ILIKE $2 OR email ILIKE $2)
ORDER BY name LIMIT 5`;

export const FIND_PRODUCTS_SQL = `SELECT product_id, name, list_price::float8 AS list_price FROM products
WHERE org_id = $1 AND lower(name) = ANY ($2::text[])`;

export const LIST_PRODUCT_NAMES_SQL = `SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 30`;

// ---------------------------------------------------------------------------
// open_order_form (step 09): the choices the order form shows. Small on
// purpose (book lesson 20.3: payload budget): names and prices only, at most
// 50 customers and 50 products, never addresses or order history.
// ---------------------------------------------------------------------------

export const FORM_CUSTOMERS_SQL = `SELECT name, city FROM customers WHERE org_id = $1 ORDER BY name LIMIT 50`;
export const FORM_PRODUCTS_SQL = `SELECT name, round(list_price, 2)::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT 50`;

export interface OrderFormOptions {
  customers: Array<{ name: string; city: string }>;
  products: Array<{ name: string; list_price: number }>;
}

export async function orderFormOptions(client: TenantClient, orgId: string): Promise<OrderFormOptions> {
  const customers = await client.query<{ name: string; city: string }>(FORM_CUSTOMERS_SQL, [orgId]);
  const products = await client.query<{ name: string; list_price: number }>(FORM_PRODUCTS_SQL, [orgId]);
  return { customers: customers.rows, products: products.rows };
}

// Serialises order numbering within ONE company, for this transaction only.
export const LOCK_ORDER_NUMBERS_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('order_no:' || $1, 0))`;

export const NEXT_ORDER_NO_SQL = `SELECT 'SO-' || lpad((coalesce(max(substring(order_no FROM 4)::int), 0) + 1)::text, 4, '0') AS order_no
FROM orders WHERE org_id = $1`;

export const INSERT_ORDER_SQL = `INSERT INTO orders (org_id, order_no, customer_id, order_date, created_by, draft_id, import_id, import_row)
VALUES ($1, $2, $3, $4::date, $5, $6::uuid, $7::uuid, $8::int)
RETURNING order_id`;

// The order already saved from this draft, if any (migration 012).
export const ORDER_FOR_DRAFT_SQL = `SELECT order_no FROM orders WHERE org_id = $1 AND draft_id = $2::uuid`;

// The order already saved from this import line, if any (migration 013).
export const ORDER_FOR_IMPORT_ROW_SQL = `SELECT order_no FROM orders WHERE org_id = $1 AND import_id = $2::uuid AND import_row = $3`;

// unit_price is COPIED from today's list price, in SQL, inside the same
// transaction: the price this sale was made at (the copy on purpose, step 5).
export const INSERT_ITEMS_SQL = `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT $1, $2, p.product_id, x.quantity, p.list_price
FROM unnest($3::int[], $4::int[]) AS x(product_id, quantity)
  JOIN products p ON p.org_id = $1 AND p.product_id = x.product_id`;

/** The customer and products of an order, checked against this company's data. */
export interface OrderParts {
  customer: { customer_id: number; name: string; city: string } | null;
  /** Catalog products by lower-case name. */
  products: Map<string, { product_id: number; name: string; list_price: number }>;
}

/**
 * Checks a customer (if given) and products by exact name, in THIS company
 * only, and throws an OrderInputError the model can act on if one is
 * missing. Used by create_order and submit_draft (inside their write
 * transaction) and by add_to_draft (in a read-only one), so a draft never
 * holds a name the order would later refuse.
 */
export async function checkOrderParts(client: TenantClient, orgId: string, input: { customer?: string | null; items: Array<{ product: string }> }, nothingSaved = "No order was created."): Promise<OrderParts> {
  // 1. The customer, by exact name or email, in this company only.
  let customer: OrderParts["customer"] = null;
  if (input.customer) {
    const customers = await client.query<{ customer_id: number; name: string; city: string }>(FIND_CUSTOMER_SQL, [orgId, input.customer]);
    if (customers.rows.length === 0) {
      const close = await client.query<{ name: string }>(SUGGEST_CUSTOMERS_SQL, [orgId, likePattern(input.customer.split(/\s+/)[0] ?? "")]);
      const hint = close.rows.length ? ` Customers with a similar name: ${close.rows.map((r) => quoteData(r.name, 60)).join(", ")}.` : "";
      // Step 16: names from the model or a CSV are QUOTED data in our message (src/untrusted.ts).
      throw new OrderInputError(`No customer named ${quoteData(input.customer)} was found. Use the customer's exact name or email, as list_orders shows it.${hint} ${nothingSaved}`, `No customer named ${quoteData(input.customer, 60)}.`);
    }
    if (customers.rows.length > 1) {
      throw new OrderInputError(`More than one customer matches ${quoteData(input.customer)}. Use the customer's email instead. ${nothingSaved}`, `More than one customer matches ${quoteData(input.customer, 60)}; use the email.`);
    }
    customer = customers.rows[0];
  }

  // 2. The products, by exact name, in this company only.
  const wanted = input.items.map((i) => i.product.toLowerCase());
  const products = await client.query<{ product_id: number; name: string; list_price: number }>(FIND_PRODUCTS_SQL, [orgId, wanted]);
  const byName = new Map(products.rows.map((p) => [p.name.toLowerCase(), p]));
  const missing = input.items.filter((i) => !byName.has(i.product.toLowerCase())).map((i) => quoteData(i.product, 60));
  if (missing.length) {
    const catalog = await client.query<{ name: string }>(LIST_PRODUCT_NAMES_SQL, [orgId]);
    throw new OrderInputError(
      `No product named ${missing.join(", ")} was found. Use exact product names. Your catalog: ${catalog.rows.map((r) => r.name).join(", ") || "(empty)"}. ${nothingSaved}`,
      `No product named ${missing.join(", ")}.`,
    );
  }
  return { customer, products: byName };
}

export async function createOrder(client: TenantClient, orgId: string, userId: string, input: NewOrder): Promise<CreatedOrder> {
  // 1 and 2. The customer and the products, in this company only.
  const { customer, products: byName } = await checkOrderParts(client, orgId, input);
  if (!customer) throw new OrderInputError("An order needs a customer. No order was created.");

  // 3. The next order number, safe against two orders at the same moment.
  await client.query(LOCK_ORDER_NUMBERS_SQL, [orgId]);

  // 3b. A draft sent twice (a retry after a lost reply): under the same lock,
  // so two submits at the same moment can't both miss the first one's order.
  if (input.draftId) {
    const saved = await client.query<{ order_no: string }>(ORDER_FOR_DRAFT_SQL, [orgId, input.draftId]);
    if (saved.rows[0]) {
      const existing = await getOrder(client, orgId, saved.rows[0].order_no);
      if (existing) return { ...existing, already_submitted: true };
    }
  }
  // 3c. The same for an import line delivered twice (step 12).
  if (input.importKey) {
    const saved = await client.query<{ order_no: string }>(ORDER_FOR_IMPORT_ROW_SQL, [orgId, input.importKey.importId, input.importKey.row]);
    if (saved.rows[0]) {
      const existing = await getOrder(client, orgId, saved.rows[0].order_no);
      if (existing) return { ...existing, already_submitted: true };
    }
  }
  const orderNo = (await client.query<{ order_no: string }>(NEXT_ORDER_NO_SQL, [orgId])).rows[0].order_no;

  // 4. The header, then its lines. Any failure rolls BOTH back (forTenant).
  const orderId = (await client.query<{ order_id: number }>(INSERT_ORDER_SQL, [orgId, orderNo, customer.customer_id, input.orderDate, userId, input.draftId ?? null, input.importKey?.importId ?? null, input.importKey?.row ?? null])).rows[0].order_id;
  const ids = input.items.map((i) => (byName.get(i.product.toLowerCase()) as { product_id: number }).product_id);
  const inserted = await client.query(INSERT_ITEMS_SQL, [orgId, orderId, ids, input.items.map((i) => i.quantity)]);
  if (inserted.rowCount !== input.items.length) {
    // Cannot happen after the checks above; if it does, refuse the whole order.
    throw new Error("order_items insert count mismatch");
  }

  const lines = await client.query<OrderLine>(ORDER_LINES_SQL, [orgId, orderId]);
  const created: CreatedOrder = {
    order_no: orderNo,
    order_date: input.orderDate,
    customer: customer.name,
    city: customer.city,
    created_in_chat: true,
    lines: lines.rows,
    total: roundMoney(lines.rows.reduce((n, l) => n + l.line_total, 0)),
    already_submitted: false,
  };
  // 5. Step 15: the order's events, in this same transaction (the outbox).
  // Still under the order-number lock, so within one company the events
  // are numbered in commit order (the poll cursor relies on it).
  if (input.events) {
    await recordOrderEvents(client, orgId, userId, input.events, { ...created, lines: created.lines.length });
  }
  return created;
}
