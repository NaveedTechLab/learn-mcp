import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { DatabaseUnavailableError, type TenantClient, type TenantOptions } from "./db";
import { createOrder, getOrder, listOrders, type OrderCursor, OrderInputError, salesSummary } from "./orders";
import {
  answerQuestion,
  COMPARISON_NAMES,
  COMPARISONS,
  compareDesigns,
  describeSchema,
  periodRange,
  QUESTION_NAMES,
  QUESTIONS,
  type Row,
} from "./sales";
import type { Caller, CompanyMember } from "./tenant";

// Tool names, descriptions and schemas are prompts: the model never reads this
// code, only them, so they say plainly what each tool does and when to use it.
//
// The sales tools run only SQL written in src/sales.ts and src/orders.ts,
// and only through ctx.tenant (forTenant in src/db.ts): one transaction with
// the company set, read-only for every tool except create_order.
// None of them takes SQL, a table name, a company or a user as input: the
// company comes from the verified token (caller.orgId).

// ---------------------------------------------------------------------------
// Errors the model can act on. A tool result with isError: true tells the
// model the call failed AND what to do next; a thrown exception tells it nothing.
// ---------------------------------------------------------------------------

function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

const DB_DOWN = "The sales database could not be reached just now. Nothing was changed. Wait a moment and try the same call again.";

/**
 * Runs database work and turns a failure into a clear, recoverable tool error.
 * Logs carry the error's code and message only, never rows or input values
 * (book lesson 19.10: no rows in logs).
 */
async function safely<T>(work: () => Promise<T>, done: (value: T) => ReturnType<typeof toolError> | { content: Array<{ type: "text"; text: string }>; structuredContent: Record<string, unknown> }) {
  try {
    return done(await work());
  } catch (error) {
    if (error instanceof OrderInputError) return toolError(error.message);
    if (!(error instanceof DatabaseUnavailableError)) {
      const code = (error as { code?: string }).code ?? "no-code";
      console.error(`sales query failed (${code}):`, (error as Error).message);
    }
    return toolError(DB_DOWN);
  }
}

/** A few rows as plain text lines, so a client that ignores structuredContent still sees the answer. */
function rowsAsText(rows: Row[], max = 15): string {
  if (rows.length === 0) return "(no rows)";
  const lines = rows.slice(0, max).map((r) => Object.entries(r).map(([k, v]) => `${k}: ${v ?? "-"}`).join(" | "));
  if (rows.length > max) lines.push(`... and ${rows.length - max} more row(s) in structuredContent.`);
  return lines.join("\n");
}

const cellSchema = z.union([z.string(), z.number(), z.null()]);
const rowSchema = z.record(z.string(), cellSchema);

// ---------------------------------------------------------------------------
// describe_schema
// ---------------------------------------------------------------------------

const describeSchemaInput = z.object({
  include_staging: z
    .boolean()
    .default(false)
    .describe("Also describe staging.flat_sales, the original flat spreadsheet. Set true only when comparing the old and new designs."),
});

const describeSchemaOutput = z.object({
  tables: z
    .array(
      z.object({
        table: z.string().describe("schema.table"),
        purpose: z.string().describe("What one row of this table means."),
        columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
        primaryKey: z.string().nullable().describe("The primary key, as Postgres defines it."),
        foreignKeys: z.array(z.string()).describe("Columns that point to another table's key."),
        unique: z.array(z.string()).describe("Column sets that may not repeat within a company."),
        checks: z.array(z.string()).describe("CHECK rules every row must pass."),
      }),
    )
    .describe("The tables of the sales database, read live from Postgres."),
});

// ---------------------------------------------------------------------------
// answer_business_question
// ---------------------------------------------------------------------------

const questionList = QUESTION_NAMES.map((q) => `${q} (${QUESTIONS[q].title})`).join("; ");

const answerQuestionInput = z.object({
  question: z
    .enum(QUESTION_NAMES)
    .describe(`Which business question to answer: ${questionList}.`),
  period: z
    .string()
    .regex(/^\d{4}(-(0[1-9]|1[0-2]))?$/, 'Use "YYYY" for a year or "YYYY-MM" for a month, for example "2026" or "2026-11".')
    .optional()
    .describe('Optional time filter on the order date: a year "2026" or a month "2026-11". Leave out for all time. Ignored by lapsed_customers.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(25)
    .default(10)
    .describe("How many rows at most, for ranked questions (top_products, best_customers, repeat_customers, lapsed_customers). 1 to 25, default 10."),
});

const answerQuestionOutput = z.object({
  question: z.enum(QUESTION_NAMES),
  title: z.string().describe("The question in words."),
  period: z.string().nullable().describe("The period applied, or null for all time."),
  rows: z.array(rowSchema).describe("The answer. Money is in the company's currency (PKR for the demo data)."),
  sql: z.string().describe("The fixed, reviewed SQL that produced the answer ($1 is the user's company)."),
});

// ---------------------------------------------------------------------------
// compare_designs
// ---------------------------------------------------------------------------

const compareDesignsInput = z.object({
  comparison: z
    .enum(COMPARISON_NAMES)
    .describe(
      `Which check to run on both designs: ${COMPARISON_NAMES.map((c) => `${c} (${COMPARISONS[c]})`).join("; ")}.`,
    ),
});

const compareDesignsOutput = z.object({
  comparison: z.enum(COMPARISON_NAMES),
  question: z.string(),
  flat: z.array(rowSchema).describe("What the flat spreadsheet (staging.flat_sales) says."),
  normalized: z.array(rowSchema).describe("What the normalized tables say."),
  anomalies: z.array(z.string()).describe("Each problem the flat design causes, in one sentence."),
  lesson: z.string().describe("The normal-form rule that explains the difference."),
});

// ---------------------------------------------------------------------------
// list_company_members (from step 4)
// ---------------------------------------------------------------------------

const roleSchema = z.enum(["admin", "member"]);

const listCompanyMembersInput = z.object({});
const listCompanyMembersOutput = z.object({
  members: z
    .array(
      z.object({
        name: z.string().describe("The member's name."),
        email: z.string().describe("The member's email address."),
        role: roleSchema.describe("admin (can manage the company) or member."),
        joinedAt: z.string().describe("When they joined the company, in ISO 8601 (UTC)."),
      }),
    )
    .describe("Everyone in the caller's company, oldest member first."),
});

// ---------------------------------------------------------------------------
// list_orders, get_order, get_sales_summary, create_order
// ---------------------------------------------------------------------------

const isoDate = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, "Use a date like 2026-11-30 (YYYY-MM-DD).")
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), "That date does not exist.");

// The cursor is opaque to the model: base64url of {"date","id"} from the last
// order of the previous page. It only says where to continue; the company
// still comes from the token, so a cursor can never open another company's page.
const cursorShape = z.object({ date: isoDate, id: z.number().int().positive() });

function encodeCursor(cursor: OrderCursor): string {
  return btoa(JSON.stringify(cursor)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(text: string): OrderCursor | null {
  try {
    const parsed = cursorShape.safeParse(JSON.parse(atob(text.replaceAll("-", "+").replaceAll("_", "/"))));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const listOrdersInput = z.object({
  from: isoDate.optional().describe("Only orders on or after this date (YYYY-MM-DD)."),
  to: isoDate.optional().describe("Only orders on or before this date (YYYY-MM-DD)."),
  customer: z.string().trim().min(2).max(100).optional().describe("Only orders from customers whose name or email contains this text, for example \"Karachi\"."),
  product: z.string().trim().min(2).max(100).optional().describe("Only orders that include a product whose name contains this text, for example \"cricket bat\"."),
  page_size: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50. Default 20."),
  cursor: z.string().max(200).optional().describe("To get the next page, pass next_cursor from the previous call with the SAME filters. Leave out for the first page."),
});

const orderRowSchema = z.object({
  order_no: z.string().describe("The order number, like SO-1042."),
  order_date: z.string().describe("YYYY-MM-DD"),
  customer: z.string(),
  city: z.string(),
  lines: z.number().int().describe("How many different products are on the order."),
  total: z.number().describe("Order total in the company's currency."),
});

const listOrdersOutput = z.object({
  orders: z.array(orderRowSchema).describe("This page of orders, newest first."),
  next_cursor: z.string().nullable().describe("Pass this as cursor to get the next page; null when this is the last page."),
  matching: z.object({ orders: z.number().int(), revenue: z.number() }).describe("How many orders match the filters in total, across all pages, and their revenue."),
});

const getOrderInput = z.object({
  order_no: z.string().trim().regex(/^SO-\d{4,}$/i, "Order numbers look like SO-1042.").describe("The order number, like SO-1042, as list_orders shows it."),
});

const orderLineSchema = z.object({ product: z.string(), quantity: z.number().int(), unit_price: z.number(), line_total: z.number() });
const orderDetailSchema = z.object({
  order_no: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  created_in_chat: z.boolean().describe("True if the order was recorded through this assistant (create_order)."),
  lines: z.array(orderLineSchema),
  total: z.number(),
});

const summaryInput = z.object({
  group_by: z.enum(["month", "product", "customer"]).describe("Totals per month, per product (top first) or per customer (top first)."),
  from: isoDate.optional().describe("Only orders on or after this date (YYYY-MM-DD)."),
  to: isoDate.optional().describe("Only orders on or before this date (YYYY-MM-DD)."),
  limit: z.number().int().min(1).max(25).default(10).describe("For product and customer: how many top rows, 1 to 25. Default 10. Ignored for month."),
});

const summaryOutput = z.object({
  group_by: z.enum(["month", "product", "customer"]),
  from: z.string().nullable(),
  to: z.string().nullable(),
  totals: z.object({ orders: z.number().int(), revenue: z.number(), average_order_value: z.number() }).describe("Totals over ALL matching orders, not only the rows shown."),
  groups: z.array(rowSchema).describe("One row per month, product or customer."),
});

const createOrderInput = z.object({
  customer: z.string().trim().min(2).max(200).describe("The customer's exact name or email, as list_orders shows it. The customer must already exist."),
  items: z
    .array(
      z.object({
        product: z.string().trim().min(2).max(200).describe("The product's exact name from the catalog."),
        quantity: z.number().int().min(1).max(10_000).describe("How many units, 1 to 10,000."),
      }),
    )
    .min(1)
    .max(20)
    .refine((items) => new Set(items.map((i) => i.product.toLowerCase())).size === items.length, "Each product may appear once; add the quantities together instead.")
    .describe("The products on the order, 1 to 20 lines. The price is taken from today's catalog; you cannot set it."),
  order_date: isoDate.optional().describe("The order date (YYYY-MM-DD). Leave out for today. Cannot be in the future."),
});

/** What the tools need: who is calling, the company directory, and the sales database. */
export interface ToolContext {
  caller: Caller;
  listMembers: () => Promise<CompanyMember[]>;
  /** Runs work in ONE transaction for the caller's company (forTenant in src/db.ts). */
  tenant: <T>(work: (client: TenantClient) => Promise<T>, options?: TenantOptions) => Promise<T>;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// Adds data; never changes or deletes existing rows. Not idempotent: calling
// it twice records two orders.
const ADDS_DATA = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const RO = { readOnly: true } as const;

/** Today's date in UTC, YYYY-MM-DD. */
const todayUtc = () => new Date().toISOString().slice(0, 10);

/**
 * Registers this step's tools on a server. Called once per request by the
 * factory, with the caller already verified, so every tool is bound to one
 * user in one company.
 */
export function registerTools(server: McpServer, { caller, listMembers, tenant }: ToolContext): void {
  // The only company any query here can see. From the verified token, never from input.
  const orgId = caller.orgId;

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Show the tables of the user's sales database: what each table holds, its columns, primary key, foreign keys and constraints. No data rows. Use it when the user asks how the sales data is organized, what a table or key is for, or why the design is normalized. For actual numbers use answer_business_question.",
      inputSchema: describeSchemaInput,
      outputSchema: describeSchemaOutput,
      annotations: READ_ONLY,
    },
    async ({ include_staging }) =>
      safely(
        () => tenant((client) => describeSchema(client, include_staging), RO),
        (tables) => {
          const text = tables
            .map((t) => `${t.table}: ${t.purpose}\n  columns: ${t.columns.map((c) => c.name).join(", ")}\n  ${t.primaryKey ?? "no primary key"}${t.foreignKeys.length ? `\n  ${t.foreignKeys.join("\n  ")}` : ""}`)
            .join("\n");
          return { content: [{ type: "text", text }], structuredContent: { tables } };
        },
      ),
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of ten fixed business questions from the user's own sales data, optionally for one year or month: monthly revenue, top products, best customers, revenue by category or city, average order value, repeat customers, products never sold, customers with no order in 90 days, and products sold below or above today's list price. Use it for questions like \"who bought the most last month?\" or \"how did sales go this year?\". If the user's question is not one of these, say so rather than guessing. It cannot run custom SQL.",
      inputSchema: answerQuestionInput,
      outputSchema: answerQuestionOutput,
      annotations: READ_ONLY,
    },
    async ({ question, period, limit }) => {
      const { from, to } = periodRange(period);
      return safely(
        () => tenant((client) => answerQuestion(client, question, { orgId, from, to, limit }), RO),
        (answer) => {
          const appliedPeriod = answer.usesPeriod ? (period ?? null) : null;
          const header = `${answer.title}${appliedPeriod ? ` (${appliedPeriod})` : ""}: ${answer.rows.length} row(s).`;
          const hint = answer.rows.length === 0 ? "\nNo sales match. Your company may have no sales data yet, or none in this period." : "";
          return {
            content: [{ type: "text", text: `${header}\n${rowsAsText(answer.rows)}${hint}` }],
            structuredContent: { question, title: answer.title, period: appliedPeriod, rows: answer.rows, sql: answer.sql },
          };
        },
      );
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet with the normalized design",
      description:
        "Run the same check against the original flat sales spreadsheet and the normalized tables, and list the anomalies the flat design causes (a customer with two cities or two names, a category with two names, totals that cannot be summed). Use it when the user asks why the spreadsheet was a problem, why the data was normalized, or why a customer showed two different cities.",
      inputSchema: compareDesignsInput,
      outputSchema: compareDesignsOutput,
      annotations: READ_ONLY,
    },
    async ({ comparison }) =>
      safely(
        () => tenant((client) => compareDesigns(client, orgId, comparison), RO),
        (result) => {
          const found = result.anomalies.length
            ? result.anomalies.map((a) => `- ${a}`).join("\n")
            : "- No differences found. Your company may not have the sample spreadsheet loaded.";
          return {
            content: [{ type: "text", text: `${result.question}\n${found}\nWhy: ${result.lesson}` }],
            structuredContent: { comparison, ...result },
          };
        },
      ),
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders, page by page",
      description:
        "List the user's sales orders, newest first, one page at a time, with optional filters: a date range, part of a customer's name or email, part of a product name. Each page also says how many orders match in total and their revenue. To see more, call again with next_cursor and the same filters. Use it to browse or find orders; for totals use get_sales_summary, and for one order's lines use get_order.",
      inputSchema: listOrdersInput,
      outputSchema: listOrdersOutput,
      annotations: READ_ONLY,
    },
    async ({ from, to, customer, product, page_size, cursor }) => {
      const position = cursor ? decodeCursor(cursor) : null;
      if (cursor && !position) {
        return toolError("That cursor is not valid. Call list_orders again without a cursor to start from the first page.");
      }
      const filters = { from: from ?? null, to: to ?? null, customer: customer ?? null, product: product ?? null };
      return safely(
        () => tenant((client) => listOrders(client, orgId, filters, page_size, position), RO),
        (page) => {
          const next = page.next ? encodeCursor(page.next) : null;
          const lines = page.orders.map((o) => `${o.order_no} | ${o.order_date} | ${o.customer} (${o.city}) | ${o.lines} line(s) | ${o.total}`);
          const header = `${page.matching.orders} order(s) match, revenue ${page.matching.revenue}. Showing ${page.orders.length}${next ? "; there are more pages." : "; this is the last page."}`;
          // The cursor VALUE goes in the text too: some clients show the model
          // only the text content, so a cursor kept only in structuredContent
          // never reaches it (found when testing in Claude).
          const footer = next ? `\nnext_cursor: ${next}\n(For the next page, call list_orders again with cursor set to this value and the same filters.)` : "";
          return {
            content: [{ type: "text", text: `${header}\n${lines.join("\n") || "(no orders)"}${footer}` }],
            structuredContent: { orders: page.orders, next_cursor: next, matching: page.matching },
          };
        },
      );
    },
  );

  server.registerTool(
    "get_order",
    {
      title: "Show one order",
      description:
        "Show one sales order by its number (like SO-1042): customer, date, each product with quantity and the price paid, and the total. Use it after list_orders, or to check an order just created.",
      inputSchema: getOrderInput,
      outputSchema: orderDetailSchema,
      annotations: READ_ONLY,
    },
    async ({ order_no }) =>
      safely(
        () => tenant((client) => getOrder(client, orgId, order_no.toUpperCase()), RO),
        (order) => {
          // The same answer whether the order does not exist or belongs to
          // another company: the reply must not reveal that it exists (19.10).
          if (!order) return toolError(`Order ${order_no.toUpperCase()} was not found. Check the number with list_orders.`);
          const lines = order.lines.map((l) => `- ${l.product}: ${l.quantity} x ${l.unit_price} = ${l.line_total}`);
          return {
            content: [{ type: "text", text: `${order.order_no} on ${order.order_date} for ${order.customer} (${order.city}), total ${order.total}\n${lines.join("\n")}` }],
            structuredContent: { ...order },
          };
        },
      ),
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Summarize the user's sales for a date range: total orders, revenue and average order value, plus totals per month, per product or per customer. Use it for questions like \"how much did we sell each month this year?\" or \"who were our top customers in November?\". Small enough to answer from directly; use list_orders to see individual orders.",
      inputSchema: summaryInput,
      outputSchema: summaryOutput,
      annotations: READ_ONLY,
    },
    async ({ group_by, from, to, limit }) =>
      safely(
        () => tenant((client) => salesSummary(client, orgId, group_by, from ?? null, to ?? null, limit), RO),
        (summary) => {
          const range = `${from ?? "the start"} to ${to ?? "today"}`;
          const header = `Sales from ${range}: ${summary.totals.orders} order(s), revenue ${summary.totals.revenue}, average order ${summary.totals.average_order_value}. By ${group_by}:`;
          const hint = summary.totals.orders === 0 ? "\nNo sales match. Your company may have no sales data yet, or none in this range." : "";
          return {
            content: [{ type: "text", text: `${header}\n${rowsAsText(summary.groups)}${hint}` }],
            structuredContent: { group_by, from: from ?? null, to: to ?? null, ...summary },
          };
        },
      ),
  );

  server.registerTool(
    "create_order",
    {
      title: "Record a new order",
      description:
        "Record a new sales order for an existing customer, with one or more products and quantities. Prices come from today's catalog and are saved with the order. The order and all its lines are saved together or not at all. Use it only when the user clearly asks to record or place an order; confirm the customer, products and quantities with them first if anything is unclear. Each call creates a NEW order, so do not retry a call that succeeded.",
      inputSchema: createOrderInput,
      outputSchema: orderDetailSchema,
      annotations: ADDS_DATA,
    },
    async ({ customer, items, order_date }) => {
      const date = order_date ?? todayUtc();
      if (date > todayUtc()) return toolError(`The order date ${date} is in the future. Use today's date (${todayUtc()}) or an earlier one. No order was created.`);
      return safely(
        // Not read-only: the header and its lines are written in this ONE transaction.
        () => tenant((client) => createOrder(client, orgId, caller.userId, { customer, items, orderDate: date })),
        (order) => {
          const lines = order.lines.map((l) => `- ${l.product}: ${l.quantity} x ${l.unit_price} = ${l.line_total}`);
          return {
            content: [{ type: "text", text: `Recorded ${order.order_no} on ${order.order_date} for ${order.customer}, total ${order.total}.\n${lines.join("\n")}` }],
            structuredContent: { ...order },
          };
        },
      );
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List my company's members",
      description:
        "List the people in the user's company with their roles (admin or member). Only company admins may use this; for members it returns a permission error. Use it when an admin asks who is in the company or who the admins are.",
      inputSchema: listCompanyMembersInput,
      outputSchema: listCompanyMembersOutput,
      annotations: READ_ONLY,
    },
    async () => {
      // The role check runs on the server on EVERY call. Hiding a tool from a
      // list would not be enough: anyone who knows its name can still call it.
      if (caller.role !== "admin") {
        return toolError(
          "403 Forbidden: only company admins can list the company's members, and you are a member. Ask an admin of your company if you need this list.",
        );
      }
      let members: CompanyMember[];
      try {
        members = await listMembers();
      } catch {
        return toolError("The company directory could not be reached just now. Wait a moment and try again.");
      }
      const lines = members.map((m) => `- ${m.name} <${m.email}> | ${m.role} | joined ${m.joinedAt.slice(0, 10)}`);
      return {
        content: [{ type: "text", text: `${members.length} member(s) in your company:\n${lines.join("\n")}` }],
        structuredContent: { members },
      };
    },
  );
}
