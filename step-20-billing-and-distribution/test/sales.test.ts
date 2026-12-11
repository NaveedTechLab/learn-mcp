import { beforeAll, describe, expect, it } from "vitest";
import { connect, rpc as rpcAs, seedCompany, uniqueEmail } from "./helpers";

// The sales tools against a real Postgres holding the real migrations
// (test/test-db.ts). One signed-in user whose company gets the demo sales.
let token = "";
let orgId = "";
beforeAll(async () => {
  ({ token, orgId } = await connect({ email: uniqueEmail("sales"), name: "Sales Tester" }));
});

const callTool = (name: string, args: Record<string, unknown> = {}) => rpcAs(token, "tools/call", { name, arguments: args }, name);
const ask = async (question: string, extra: Record<string, unknown> = {}) => {
  const reply = await callTool("answer_business_question", { question, ...extra });
  expect(reply.result.isError, reply.result.content?.[0]?.text).toBeFalsy();
  return reply.result.structuredContent as { rows: Array<Record<string, string | number | null>>; period: string | null; sql: string };
};

describe("learn-mcp-step-20 tools", () => {
  it("lists the sales, order, admin and company tools, with honest annotations", async () => {
    const reply = await rpcAs(token, "tools/list", {});
    const tools = reply.result.tools as Array<{ name: string; annotations: Record<string, boolean>; outputSchema?: unknown; inputSchema: { properties?: Record<string, unknown> } }>;
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_policy_document", "add_to_draft", "answer_business_question", "approve_report", "bulk_import_orders", "cancel_sales_report", "clear_draft", "compare_designs", "create_order", "describe_schema",
      "find_products", "generate_sales_report", "get_company_playbook", "get_company_settings", "get_import_status", "get_my_plan", "get_order", "get_report_status", "get_sales_summary", "invite_member", "list_audit_log", "list_company_members",
      "list_my_companies", "list_orders", "list_recent_events", "open_order_form", "remove_member", "search_sales_policy", "show_sales_dashboard", "start_sales_report", "submit_draft", "update_company_playbook",
      "update_company_settings", "upgrade_plan", "view_draft",
    ]);
    // Writers: two only ADD rows (an order, an invitation); two CHANGE
    // existing data (a setting, a membership), so they are destructive.
    // Step 11: add_to_draft changes only the user's own draft, and
    // submit_draft adds an order (idempotent per draft): neither destroys.
    // Step 12: bulk_import_orders adds orders (in the background), each call a new import.
    // Step 13: start_sales_report adds a report run (each call a new one), and
    // approve_report moves a saved report to published (nothing destroyed, idempotent).
    // Step 14: generate_sales_report adds a report run (a task), each call a new one.
    // Step 20: upgrade_plan adds a Checkout session (each call a new one); the
    // plan itself changes only through Stripe's webhook.
    const ADDS = ["create_order", "invite_member", "add_to_draft", "submit_draft", "bulk_import_orders", "start_sales_report", "approve_report", "generate_sales_report", "upgrade_plan"];
    // add_policy_document and update_company_playbook REPLACE a whole
    // document or playbook, so they are destructive too.
    // Step 14: cancel_sales_report stops a run for good (idempotent).
    const CHANGES = ["update_company_settings", "remove_member", "add_policy_document", "update_company_playbook", "clear_draft", "cancel_sales_report"];
    for (const tool of tools) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(![...ADDS, ...CHANGES].includes(tool.name));
      expect(tool.annotations.destructiveHint, tool.name).toBe(CHANGES.includes(tool.name));
      if (["create_order", "add_to_draft", "bulk_import_orders", "start_sales_report", "generate_sales_report"].includes(tool.name)) expect(tool.annotations.idempotentHint, tool.name).toBe(false);
      if (tool.name === "submit_draft" || tool.name === "approve_report") expect(tool.annotations.idempotentHint, tool.name).toBe(true);
      // generate_sales_report has none on purpose: to a client with MCP tasks
      // it answers with a task handle, not a tool result.
      if (tool.name !== "generate_sales_report") expect(tool.outputSchema, tool.name).toBeDefined();
      // The model can pick a question, never send SQL or name a table.
      const props = Object.keys(tool.inputSchema.properties ?? {});
      expect(props.filter((p) => /sql|query|table|where/i.test(p)), tool.name).toEqual([]);
    }
  });

  it("answers with no rows, and says why, before the company has any sales", async () => {
    const reply = await callTool("answer_business_question", { question: "best_customers" });
    expect(reply.result.structuredContent.rows).toEqual([]);
    expect(reply.result.content[0].text).toContain("no sales data yet");
  });

  it("copies the demo sales into the company once, and never twice", async () => {
    expect(await seedCompany(orgId)).toBe(125);
    expect(await seedCompany(orgId)).toBe(0);
  });
});

describe("answer_business_question", () => {
  it("monthly_revenue covers the 12 months of data, and its total matches the order lines", async () => {
    const { rows } = await ask("monthly_revenue");
    expect(rows.map((r) => r.month)).toEqual([
      "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05",
      "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11",
    ]);
    expect(rows.reduce((n, r) => n + (r.orders as number), 0)).toBe(125);

    // Checked a second way: the comparison tool sums order_items directly.
    const total = await callTool("compare_designs", { comparison: "total_revenue" });
    const viaMonths = rows.reduce((n, r) => n + (r.revenue as number), 0);
    expect(viaMonths).toBeCloseTo(total.result.structuredContent.normalized[0].revenue, 2);
  });

  it("filters by month", async () => {
    const { rows, period } = await ask("monthly_revenue", { period: "2026-11" });
    expect(period).toBe("2026-11");
    expect(rows.map((r) => r.month)).toEqual(["2026-11"]);
  });

  it("best_customers ranks by revenue, not by number of orders, and shows the current city", async () => {
    const { rows } = await ask("best_customers", { limit: 3 });
    expect(rows).toHaveLength(3);
    // Lahore Traders places fewer, bigger orders than Karachi Sports Mart.
    expect(rows[0]).toMatchObject({ customer: "Lahore Traders Ltd", orders: 24, revenue: 932050 });
    expect(rows[1]).toMatchObject({ customer: "Karachi Sports Mart", city: "Hyderabad", orders: 40, revenue: 516500 });
  });

  it("finds the product and the customer the spreadsheet had no room for", async () => {
    const never = await ask("products_never_sold");
    expect(never.rows.map((r) => r.product)).toEqual(["Hockey Stick (Composite)"]);

    const lapsed = await ask("lapsed_customers");
    expect(lapsed.rows[0]).toMatchObject({ customer: "Bahawalpur Sports Corner", last_order: null });
  });

  it("price_changes shows old sales kept their price (the copy on purpose)", async () => {
    const { rows } = await ask("price_changes");
    expect(rows.find((r) => r.product === "Cricket Bat (English Willow)")).toMatchObject({ list_price: 4950, lowest_price_paid: 4500, highest_price_paid: 4950 });
  });

  it("every one of the ten questions runs", async () => {
    for (const question of [
      "monthly_revenue", "top_products", "best_customers", "revenue_by_category", "revenue_by_city",
      "average_order_value", "repeat_customers", "products_never_sold", "lapsed_customers", "price_changes",
    ]) {
      const { sql } = await ask(question, { period: "2026" });
      expect(sql, question).toContain("$1");
    }
  });

  it("rejects a question that is not on the list, and a bad period", async () => {
    for (const args of [{ question: "drop_tables" }, { question: "monthly_revenue", period: "2026-13" }]) {
      const reply = await callTool("answer_business_question", args);
      expect(reply.error ?? (reply.result.isError ? reply.result : undefined), JSON.stringify(args)).toBeTruthy();
    }
  });
});

describe("describe_schema", () => {
  it("describes the five 3NF tables with the company in every key", async () => {
    const reply = await callTool("describe_schema");
    const tables = reply.result.structuredContent.tables as Array<{ table: string; primaryKey: string; foreignKeys: string[] }>;
    expect(tables.map((t) => t.table)).toEqual(["public.categories", "public.products", "public.customers", "public.orders", "public.order_items"]);
    for (const t of tables) {
      expect(t.primaryKey, t.table).toMatch(/^PRIMARY KEY \(org_id, /);
      for (const fk of t.foreignKeys) expect(fk, t.table).toMatch(/^FOREIGN KEY \(org_id, /);
    }
  });

  it("adds the flat spreadsheet only when asked", async () => {
    const reply = await callTool("describe_schema", { include_staging: true });
    expect(reply.result.structuredContent.tables.map((t: { table: string }) => t.table)).toContain("staging.flat_sales");
  });
});

describe("compare_designs", () => {
  it("shows the customer with two cities in the spreadsheet and one in customers", async () => {
    const reply = await callTool("compare_designs", { comparison: "customer_cities" });
    const result = reply.result.structuredContent;
    expect(result.flat).toEqual([{ email: "orders@karachisportsmart.example", cities: "Hyderabad | Karachi", rows: expect.any(Number) }]);
    expect(result.normalized).toEqual([{ email: "orders@karachisportsmart.example", name: "Karachi Sports Mart", city: "Hyderabad" }]);
    expect(result.anomalies[0]).toContain("Hyderabad");
  });

  it("shows a customer typed with two names, and a category with two names", async () => {
    const names = await callTool("compare_designs", { comparison: "customer_names" });
    expect(names.result.structuredContent.flat[0].names).toBe("Lahore Traders | Lahore Traders Ltd");
    const categories = await callTool("compare_designs", { comparison: "category_names" });
    expect(categories.result.structuredContent.flat[0]).toMatchObject({ code: "CRK", names: "Cricket | Cricket Gear" });
    expect(categories.result.structuredContent.normalized).toEqual([{ code: "CRK", name: "Cricket" }]);
  });

  it("shows that the flat total misses the multi-value cells", async () => {
    const reply = await callTool("compare_designs", { comparison: "total_revenue" });
    const { flat, normalized, anomalies } = reply.result.structuredContent;
    expect(flat[0].summable_rows).toBe(flat[0].rows - 4);
    expect(flat[0].revenue).toBeLessThan(normalized[0].revenue);
    expect(anomalies).toHaveLength(3);
  });
});
