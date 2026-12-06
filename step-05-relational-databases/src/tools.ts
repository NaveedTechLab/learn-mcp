import type { McpServer } from "@modelcontextprotocol/server";
import type pg from "pg";
import { z } from "zod";
import { DatabaseUnavailableError } from "./db";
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
// All three sales tools are read-only and run only SQL written in src/sales.ts.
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

/** Runs a database read and turns a failure into a clear, recoverable tool error. */
async function safely<T>(work: () => Promise<T>, done: (value: T) => ReturnType<typeof toolError> | { content: Array<{ type: "text"; text: string }>; structuredContent: Record<string, unknown> }) {
  try {
    return done(await work());
  } catch (error) {
    if (!(error instanceof DatabaseUnavailableError)) console.error("sales query failed:", (error as Error).message);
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

/** What the tools need: who is calling, the company directory, and the sales database. */
export interface ToolContext {
  caller: Caller;
  listMembers: () => Promise<CompanyMember[]>;
  /** Opens a connection to Neon for one piece of work, then closes it. */
  db: <T>(work: (client: pg.Client) => Promise<T>) => Promise<T>;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/**
 * Registers this step's tools on a server. Called once per request by the
 * factory, with the caller already verified, so every tool is bound to one
 * user in one company.
 */
export function registerTools(server: McpServer, { caller, listMembers, db }: ToolContext): void {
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
        () => db((client) => describeSchema(client, include_staging)),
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
        () => db((client) => answerQuestion(client, question, { orgId, from, to, limit })),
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
        () => db((client) => compareDesigns(client, orgId, comparison)),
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
