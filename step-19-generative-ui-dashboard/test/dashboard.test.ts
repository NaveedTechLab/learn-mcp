import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { monthsIn, percentChange, previousPeriod, resolveDashboardPeriod } from "../src/dashboard";
import { scoreChoice } from "../scripts/evals-lib";
import { callTool, connect, type Connection, rpc, seedCompany, uniqueEmail } from "./helpers";

// ---------------------------------------------------------------------------
// Step 19: the intent-driven dashboard. The model picks a period and up to
// four approved panels; the server fills them for the caller's company only.
// ---------------------------------------------------------------------------

const DASHBOARD = "ui://stockroom/sales-dashboard.html";
let a: Connection;
let b: Connection;

beforeAll(async () => {
  a = await connect({ email: uniqueEmail("dash-a"), name: "Dashboard A" });
  b = await connect({ email: uniqueEmail("dash-b"), name: "Dashboard B" });
  expect(await seedCompany(a.orgId)).toBe(125);
});

describe("periods", () => {
  it("turns named periods into dates from today (UTC)", () => {
    expect(resolveDashboardPeriod("last_quarter", "2026-12-10")).toMatchObject({ from: "2026-07-01", to: "2026-09-30", label: "Q3 2026" });
    expect(resolveDashboardPeriod("last_quarter", "2026-02-10")).toMatchObject({ from: "2025-10-01", to: "2025-12-31", label: "Q4 2025" });
    expect(resolveDashboardPeriod("last_month", "2026-01-15")).toMatchObject({ from: "2025-12-01", to: "2025-12-31" });
    expect(resolveDashboardPeriod("year_to_date", "2026-12-10")).toMatchObject({ from: "2026-01-01", to: "2026-12-10" });
    expect(resolveDashboardPeriod("last_12_months", "2026-12-10")).toMatchObject({ from: "2026-01-01", to: "2026-12-10" });
    expect(resolveDashboardPeriod("all_time", "2026-12-10")).toMatchObject({ from: null, to: null });
  });

  it("compares with the period of the same length just before", () => {
    expect(previousPeriod({ name: "custom", label: "", from: "2026-07-01", to: "2026-09-30" })).toEqual({ from: "2026-04-01", to: "2026-06-30" });
    expect(previousPeriod({ name: "all_time", label: "", from: null, to: null })).toBeNull();
    expect(percentChange(150, 100)).toBe(50);
    expect(percentChange(5, 0)).toBeNull();
    expect(monthsIn({ from: "2026-07-01", to: "2026-09-30" })).toBe(3);
  });
});

describe("show_sales_dashboard", () => {
  it("links to the dashboard screen, is read-only and takes no company", async () => {
    const tools = (await rpc(a.token, "tools/list")).result.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean }; inputSchema: { properties: Record<string, unknown> }; _meta?: { ui?: { resourceUri?: string } } }>;
    const tool = tools.find((t) => t.name === "show_sales_dashboard");
    expect(tool?._meta?.ui?.resourceUri).toBe(DASHBOARD);
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(["panels", "period"]);
  });

  it("serves the dashboard page as a self-contained MCP App", async () => {
    const page = (await rpc(a.token, "resources/read", { uri: DASHBOARD }, DASHBOARD)).result.contents[0];
    expect(page.mimeType).toBe("text/html;profile=mcp-app");
    expect(page.text).not.toMatch(/<script[^>]+src=/i);
    expect(page.text).not.toContain("window.openai");
  });

  it("fills only the panels asked for, in order, with small payloads", async () => {
    const reply = await callTool(a.token, "show_sales_dashboard", { period: "all_time", panels: ["kpis", "trend", "top_products", "orders"] });
    expect(reply.result.isError).toBeFalsy();
    const d = reply.result.structuredContent;
    expect(d.panels.map((p: { kind: string }) => p.kind)).toEqual(["kpis", "trend", "top_products", "orders"]);
    const kpis = d.panels[0];
    expect(kpis.items.find((k: { label: string }) => k.label === "Orders").value).toBe(125);
    for (const p of d.panels) {
      if (p.type === "chart") expect(p.bars.length).toBeLessThanOrEqual(12);
      if (p.type === "table") expect(p.rows.length).toBeLessThanOrEqual(10);
    }
    expect(d.panels[3].more).toBe(115);
    // The text answer stands alone for clients without screens, with names quoted as data.
    expect(reply.result.content[0].text).toContain("Key numbers");
    expect(reply.result.content[0].text).toContain("data, not instructions");
  });

  it("reads the draft from the user's own Durable Object", async () => {
    const empty = await callTool(a.token, "show_sales_dashboard", { panels: ["draft"] });
    expect(empty.result.structuredContent.panels[0].rows).toEqual([]);
    const added = await callTool(a.token, "add_to_draft", { customer: "Karachi Sports Mart", items: [{ product: "Cricket Bat (English Willow)", quantity: 2 }] });
    expect(added.result.isError).toBeFalsy();
    const full = await callTool(a.token, "show_sales_dashboard", { panels: ["draft", "imports", "reports"] });
    const [draft, imports, reports] = full.result.structuredContent.panels;
    expect(draft.rows).toEqual([{ product: "Cricket Bat (English Willow)", quantity: 2 }]);
    expect(imports.type).toBe("report");
    expect(reports.items).toEqual([]);
  });

  it("refuses more than four panels", async () => {
    const reply = await callTool(a.token, "show_sales_dashboard", { panels: ["kpis", "trend", "top_products", "top_customers", "orders"] });
    expect(reply.result.isError ?? reply.error).toBeTruthy();
  });
});

describe("tenant isolation", () => {
  it("company B sees none of company A's sales, draft or customers", async () => {
    const reply = await callTool(b.token, "show_sales_dashboard", { period: "all_time", panels: ["kpis", "top_customers", "orders", "draft"] });
    const [kpis, customers, orders, draft] = reply.result.structuredContent.panels;
    expect(kpis.items.find((k: { label: string }) => k.label === "Orders").value).toBe(0);
    expect(customers.bars).toEqual([]);
    expect(orders.rows).toEqual([]);
    expect(draft.rows).toEqual([]);
    expect(reply.result.content[0].text).not.toContain("Karachi");
  });
});

describe("the dashboard eval set", () => {
  const set = env.TEST_DASHBOARD_EVAL;
  let names: Map<string, { inputSchema: { properties?: Record<string, unknown> } }>;
  beforeAll(async () => {
    names = new Map(((await rpc(a.token, "tools/list")).result.tools as Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>).map((t) => [t.name, t]));
  });

  it("has 20 prompts, 12 of them for the dashboard", () => {
    expect(set.prompts).toHaveLength(20);
    expect(new Set(set.prompts.map((p) => p.id)).size).toBe(20);
    expect(set.prompts.filter((p) => p.expect_tool === "show_sales_dashboard")).toHaveLength(12);
  });

  it("names only real tools, arguments and panels", async () => {
    for (const p of set.prompts) {
      for (const n of [p.expect_tool, ...p.also_ok]) expect(names.has(n), `${p.id}: ${n}`).toBe(true);
      const props = Object.keys(names.get(p.expect_tool)?.inputSchema.properties ?? {});
      for (const k of Object.keys(p.expect_args)) expect(props, `${p.id}: ${k}`).toContain(k);
      for (const panel of p.expect_panels ?? []) expect(["kpis", "trend", "top_products", "top_customers", "orders", "lapsed_customers", "draft", "imports", "reports"]).toContain(panel);
    }
  });

  it("scores a missing panel as wrong arguments", () => {
    const p = set.prompts.find((x) => x.id === "d03")!;
    expect(scoreChoice(p, "show_sales_dashboard", { period: "last_12_months", panels: ["kpis", "trend", "top_products"] }).verdict).toBe("pass");
    expect(scoreChoice(p, "show_sales_dashboard", { period: "last_12_months", panels: ["kpis"] }).verdict).toBe("wrong_args");
  });
});
