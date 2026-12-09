import type { TenantClient } from "./db";

// ---------------------------------------------------------------------------
// Every SQL statement the tools can run. All of it is written and reviewed
// here; the model only picks a NAME (a question, a comparison) and a few
// validated values, which travel as parameters ($1, $2, ...), never pasted
// into the SQL text. So the model can never run SQL we did not write.
//
// Tenancy: $1 is ALWAYS the caller's company (orgId), taken from the
// verified token by src/tenant.ts. Every query filters on org_id = $1, and
// every join matches org_id too. Row-level security (db/migrations/007) is a second
// lock on the same door.
// ---------------------------------------------------------------------------

export type Cell = string | number | null;
export type Row = Record<string, Cell>;

/** Date range for a period like "2026" or "2026-11" (to is exclusive). */
export function periodRange(period: string | undefined): { from: string | null; to: string | null } {
  if (!period) return { from: null, to: null };
  const [year, month] = period.split("-").map(Number);
  if (!month) return { from: `${year}-01-01`, to: `${year + 1}-01-01` };
  const next = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
  return { from: `${period}-01`, to: `${next}-01` };
}

// The order filter most questions share: this company, inside the period.
const IN_PERIOD = `o.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date < $3::date)`;

// Joins always match on org_id as well as the id.
const ORDERS_WITH_ITEMS = `orders o
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id`;

interface QuestionArgs {
  orgId: string;
  from: string | null;
  to: string | null;
  limit: number;
}

interface Question {
  title: string;
  /** Whether the period and limit inputs change the answer. */
  usesPeriod: boolean;
  usesLimit: boolean;
  sql: string;
  params: (a: QuestionArgs) => unknown[];
}

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue and orders per month",
    usesPeriod: true,
    usesLimit: false,
    sql: `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
       count(DISTINCT o.order_id)::int AS orders,
       round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
FROM ${ORDERS_WITH_ITEMS}
WHERE ${IN_PERIOD}
GROUP BY 1
ORDER BY 1`,
    params: (a) => [a.orgId, a.from, a.to],
  },
  top_products: {
    title: "Top products by revenue",
    usesPeriod: true,
    usesLimit: true,
    sql: `SELECT p.name AS product, c.name AS category,
       sum(oi.quantity)::int AS units,
       round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
FROM ${ORDERS_WITH_ITEMS}
  JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE ${IN_PERIOD}
GROUP BY p.product_id, p.name, c.name
ORDER BY revenue DESC, product
LIMIT $4`,
    params: (a) => [a.orgId, a.from, a.to, a.limit],
  },
  best_customers: {
    title: "Best customers by revenue",
    usesPeriod: true,
    usesLimit: true,
    sql: `SELECT cu.name AS customer, cu.city,
       count(DISTINCT o.order_id)::int AS orders,
       round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
FROM ${ORDERS_WITH_ITEMS}
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
WHERE ${IN_PERIOD}
GROUP BY cu.customer_id, cu.name, cu.city
ORDER BY revenue DESC, customer
LIMIT $4`,
    params: (a) => [a.orgId, a.from, a.to, a.limit],
  },
  revenue_by_category: {
    title: "Revenue by product category",
    usesPeriod: true,
    usesLimit: false,
    sql: `SELECT c.name AS category,
       sum(oi.quantity)::int AS units,
       round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue,
       round(100 * sum(oi.quantity * oi.unit_price) / sum(sum(oi.quantity * oi.unit_price)) OVER (), 1)::float8 AS share_pct
FROM ${ORDERS_WITH_ITEMS}
  JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE ${IN_PERIOD}
GROUP BY c.category_id, c.name
ORDER BY revenue DESC`,
    params: (a) => [a.orgId, a.from, a.to],
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    usesPeriod: true,
    usesLimit: false,
    sql: `SELECT cu.city,
       count(DISTINCT cu.customer_id)::int AS customers,
       count(DISTINCT o.order_id)::int AS orders,
       round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
FROM ${ORDERS_WITH_ITEMS}
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
WHERE ${IN_PERIOD}
GROUP BY cu.city
ORDER BY revenue DESC, cu.city`,
    params: (a) => [a.orgId, a.from, a.to],
  },
  average_order_value: {
    title: "Order count, revenue and average order value",
    usesPeriod: true,
    usesLimit: false,
    sql: `WITH per_order AS (
  SELECT o.order_id, sum(oi.quantity * oi.unit_price) AS total
  FROM ${ORDERS_WITH_ITEMS}
  WHERE ${IN_PERIOD}
  GROUP BY o.order_id
)
SELECT count(*)::int AS orders,
       round(coalesce(sum(total), 0), 2)::float8 AS revenue,
       round(coalesce(avg(total), 0), 2)::float8 AS average_order_value,
       round(coalesce(max(total), 0), 2)::float8 AS largest_order
FROM per_order`,
    params: (a) => [a.orgId, a.from, a.to],
  },
  repeat_customers: {
    title: "Customers who ordered more than once",
    usesPeriod: true,
    usesLimit: true,
    sql: `SELECT cu.name AS customer, cu.city,
       count(*)::int AS orders,
       to_char(min(o.order_date), 'YYYY-MM-DD') AS first_order,
       to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
FROM orders o
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
WHERE ${IN_PERIOD}
GROUP BY cu.customer_id, cu.name, cu.city
HAVING count(*) >= 2
ORDER BY orders DESC, customer
LIMIT $4`,
    params: (a) => [a.orgId, a.from, a.to, a.limit],
  },
  products_never_sold: {
    title: "Products in the catalog with no sales",
    usesPeriod: true,
    usesLimit: false,
    sql: `SELECT p.name AS product, c.name AS category, p.list_price::float8 AS list_price
FROM products p
  JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = $1
  AND NOT EXISTS (
    SELECT 1
    FROM order_items oi
      JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
    WHERE oi.org_id = p.org_id AND oi.product_id = p.product_id
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date < $3::date))
ORDER BY p.name`,
    params: (a) => [a.orgId, a.from, a.to],
  },
  lapsed_customers: {
    title: "Customers with no order in the last 90 days",
    usesPeriod: false,
    usesLimit: true,
    sql: `SELECT cu.name AS customer, cu.city,
       to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order,
       (current_date - max(o.order_date))::int AS days_since_last_order
FROM customers cu
  LEFT JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
WHERE cu.org_id = $1
GROUP BY cu.customer_id, cu.name, cu.city
HAVING max(o.order_date) IS NULL OR max(o.order_date) < current_date - 90
ORDER BY max(o.order_date) NULLS FIRST, customer
LIMIT $2`,
    params: (a) => [a.orgId, a.limit],
  },
  price_changes: {
    title: "Products sold at a price other than today's list price",
    usesPeriod: true,
    usesLimit: false,
    sql: `SELECT p.name AS product,
       p.list_price::float8 AS list_price,
       min(oi.unit_price)::float8 AS lowest_price_paid,
       max(oi.unit_price)::float8 AS highest_price_paid,
       (count(*) FILTER (WHERE oi.unit_price <> p.list_price))::int AS lines_at_other_price
FROM ${ORDERS_WITH_ITEMS}
  JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
WHERE ${IN_PERIOD}
GROUP BY p.product_id, p.name, p.list_price
HAVING count(*) FILTER (WHERE oi.unit_price <> p.list_price) > 0
ORDER BY p.name`,
    params: (a) => [a.orgId, a.from, a.to],
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

export async function answerQuestion(client: TenantClient, name: QuestionName, args: QuestionArgs) {
  const question: Question = QUESTIONS[name];
  const { rows } = await client.query<Row>(question.sql, question.params(args));
  return { title: question.title, usesPeriod: question.usesPeriod, usesLimit: question.usesLimit, sql: question.sql, rows };
}

// ---------------------------------------------------------------------------
// describe_schema: the design, read from Postgres's own catalog (so it is
// always the live schema, not what we think we migrated). No rows of data.
// ---------------------------------------------------------------------------

export const TABLE_PURPOSES: Record<string, string> = {
  "public.categories": "One row per product category. Renaming a category changes one row.",
  "public.products": "One row per product in the catalog, pointing to its category. list_price is today's price.",
  "public.customers": "One row per customer, found by email. Their name and city are stored only here.",
  "public.orders": "One row per order: who ordered and when. Points to the customer.",
  "public.order_items": "One row per product on an order. unit_price is the price paid then (a copy on purpose).",
  "staging.flat_sales": "The original spreadsheet as imported: one row per order line, everything repeated. Kept to compare designs.",
};

export interface TableDescription {
  table: string;
  purpose: string;
  columns: Array<{ name: string; type: string; nullable: boolean }>;
  primaryKey: string | null;
  foreignKeys: string[];
  unique: string[];
  checks: string[];
}

export async function describeSchema(client: TenantClient, includeStaging: boolean): Promise<TableDescription[]> {
  const tables = Object.keys(TABLE_PURPOSES).filter((t) => includeStaging || t.startsWith("public."));
  const columns = await client.query<{ tbl: string; name: string; type: string; nullable: boolean }>(
    `SELECT table_schema || '.' || table_name AS tbl, column_name AS name, data_type AS type, is_nullable = 'YES' AS nullable
     FROM information_schema.columns
     WHERE table_schema || '.' || table_name = ANY ($1::text[])
     ORDER BY tbl, ordinal_position`,
    [tables],
  );
  const constraints = await client.query<{ tbl: string; kind: string; definition: string }>(
    `SELECT n.nspname || '.' || c.relname AS tbl, k.contype AS kind, pg_get_constraintdef(k.oid) AS definition
     FROM pg_constraint k
       JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname || '.' || c.relname = ANY ($1::text[])
     ORDER BY tbl, k.contype, k.conname`,
    [tables],
  );
  return tables.map((table) => {
    const mine = constraints.rows.filter((k) => k.tbl === table);
    const of = (kind: string) => mine.filter((k) => k.kind === kind).map((k) => k.definition);
    return {
      table,
      purpose: TABLE_PURPOSES[table],
      columns: columns.rows.filter((c) => c.tbl === table).map(({ name, type, nullable }) => ({ name, type, nullable })),
      primaryKey: of("p")[0] ?? null,
      foreignKeys: of("f"),
      unique: of("u"),
      checks: of("c"),
    };
  });
}

// ---------------------------------------------------------------------------
// compare_designs: the same question asked of the flat spreadsheet and of the
// normalized tables, to show what the flat design gets wrong.
// ---------------------------------------------------------------------------

export const COMPARISONS = {
  customer_cities: "Does each customer have one city?",
  customer_names: "Does each customer have one name?",
  category_names: "Does each category code have one name?",
  total_revenue: "What is the total revenue, and how many customers are there?",
} as const;
export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export interface Comparison {
  question: string;
  flat: Row[];
  normalized: Row[];
  anomalies: string[];
  lesson: string;
}

/** Customers (by email) whose name or city differs between rows of the spreadsheet. */
async function compareCustomerColumn(client: TenantClient, orgId: string, column: "customer_city" | "customer_name"): Promise<Comparison> {
  // The column name is one of two fixed strings from our code, never input.
  const label = column === "customer_city" ? "cities" : "names";
  const flat = await client.query<{ email: string; found: string; rows: number }>(
    `SELECT customer_email AS email,
            string_agg(DISTINCT ${column}, ' | ' ORDER BY ${column}) AS found,
            count(*)::int AS rows
     FROM staging.flat_sales
     WHERE org_id = $1
     GROUP BY customer_email
     HAVING count(DISTINCT ${column}) > 1
     ORDER BY customer_email`,
    [orgId],
  );
  const normalized = await client.query<{ email: string; name: string; city: string }>(
    `SELECT email, name, city FROM customers WHERE org_id = $1 AND email = ANY ($2::text[]) ORDER BY email`,
    [orgId, flat.rows.map((r) => r.email)],
  );
  const byEmail = new Map(normalized.rows.map((r) => [r.email, r]));
  const anomalies = flat.rows.map((r) => {
    const stored = byEmail.get(r.email);
    const now = stored ? (column === "customer_city" ? stored.city : stored.name) : "(not found)";
    return `${r.email}: the spreadsheet shows ${label} "${r.found}" across its ${r.rows} rows; the customers table stores one: "${now}".`;
  });
  return {
    question: COMPARISONS[column === "customer_city" ? "customer_cities" : "customer_names"],
    flat: flat.rows.map((r) => ({ email: r.email, [label]: r.found, rows: r.rows })),
    normalized: normalized.rows.map((r) => ({ ...r })),
    anomalies,
    lesson:
      "Update anomaly. The flat design copies the customer's details onto every order line, so a change must be made on every row; when some rows are missed, the same customer disagrees with itself. In 3NF the fact is stored once, in customers, and every order points to it.",
  };
}

export async function compareDesigns(client: TenantClient, orgId: string, name: ComparisonName): Promise<Comparison> {
  if (name === "customer_cities") return compareCustomerColumn(client, orgId, "customer_city");
  if (name === "customer_names") return compareCustomerColumn(client, orgId, "customer_name");

  if (name === "category_names") {
    const flat = await client.query<{ code: string; names: string; rows: number }>(
      `SELECT category_code AS code,
              string_agg(DISTINCT category_name, ' | ' ORDER BY category_name) AS names,
              count(*)::int AS rows
       FROM staging.flat_sales
       WHERE org_id = $1 AND category_code NOT LIKE '%;%'
       GROUP BY category_code
       HAVING count(DISTINCT category_name) > 1
       ORDER BY category_code`,
      [orgId],
    );
    const normalized = await client.query<{ code: string; name: string }>(
      `SELECT code, name FROM categories WHERE org_id = $1 AND code = ANY ($2::text[]) ORDER BY code`,
      [orgId, flat.rows.map((r) => r.code)],
    );
    const byCode = new Map(normalized.rows.map((r) => [r.code, r.name]));
    return {
      question: COMPARISONS.category_names,
      flat: flat.rows.map((r) => ({ ...r })),
      normalized: normalized.rows.map((r) => ({ ...r })),
      anomalies: flat.rows.map((r) => `Category ${r.code}: the spreadsheet uses the names "${r.names}"; the categories table stores one: "${byCode.get(r.code) ?? "(not found)"}".`),
      lesson:
        "A transitive dependency (3NF). The category name depends on the category code, not on the product or the order line, so it belongs in its own categories table, once.",
    };
  }

  // total_revenue
  const flat = await client.query<{ rows: number; summable_rows: number; revenue: number; customer_names: number; customer_emails: number }>(
    `SELECT count(*)::int AS rows,
            count(CASE WHEN quantity ~ '^[0-9]+$' AND unit_price ~ '^[0-9]+(\\.[0-9]+)?$' THEN 1 END)::int AS summable_rows,
            round(coalesce(sum(CASE WHEN quantity ~ '^[0-9]+$' AND unit_price ~ '^[0-9]+(\\.[0-9]+)?$'
                                    THEN quantity::numeric * unit_price::numeric END), 0), 2)::float8 AS revenue,
            count(DISTINCT customer_name)::int AS customer_names,
            count(DISTINCT customer_email)::int AS customer_emails
     FROM staging.flat_sales
     WHERE org_id = $1`,
    [orgId],
  );
  const normalized = await client.query<{ lines: number; revenue: number; customers: number; customers_with_orders: number }>(
    `SELECT (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS lines,
            (SELECT round(coalesce(sum(quantity * unit_price), 0), 2)::float8 FROM order_items WHERE org_id = $1) AS revenue,
            (SELECT count(*)::int FROM customers WHERE org_id = $1) AS customers,
            (SELECT count(DISTINCT customer_id)::int FROM orders WHERE org_id = $1) AS customers_with_orders`,
    [orgId],
  );
  const f = flat.rows[0];
  const n = normalized.rows[0];
  const anomalies: string[] = [];
  const skipped = f.rows - f.summable_rows;
  if (skipped > 0) {
    anomalies.push(
      `${skipped} spreadsheet row(s) hold several values in one cell (like "2; 3"), so SUM cannot read them: the flat total misses ${Math.round((n.revenue - f.revenue) * 100) / 100} of revenue (1NF).`,
    );
  }
  if (f.customer_names !== f.customer_emails) {
    anomalies.push(
      `Counting customers by name in the spreadsheet gives ${f.customer_names}, by email ${f.customer_emails}: some customers were typed with two names. The customers table has ${n.customers_with_orders} customers with orders.`,
    );
  }
  if (n.customers > n.customers_with_orders) {
    anomalies.push(
      `The customers table also holds ${n.customers - n.customers_with_orders} customer(s) with no orders yet. The spreadsheet has nowhere to put them (insert anomaly).`,
    );
  }
  return {
    question: COMPARISONS.total_revenue,
    flat: [{ ...f }],
    normalized: [{ ...n }],
    anomalies,
    lesson:
      "One value per cell (1NF) makes every number summable, and one row per customer (3NF) makes counting customers a COUNT, not a guess.",
  };
}
