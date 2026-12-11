import { beforeAll, describe, expect, it } from "vitest";
import { callTool, connect, type Connection, rpc, seedCompany, uniqueEmail } from "./helpers";

// ---------------------------------------------------------------------------
// MCP Apps widgets (core). Each screen tool points to a ui:// resource,
// the resource is one self-contained page that fetches nothing, and every
// tool still answers in text for clients that show no screens (lesson 20.9).
// ---------------------------------------------------------------------------

const SCREENS = {
  list_stock: "ui://stockroom-inventory/stock-table.html",
  get_purchase_order: "ui://stockroom-inventory/po-card.html",
  show_inventory_dashboard: "ui://stockroom-inventory/inventory-dashboard.html",
  open_reorder_form: "ui://stockroom-inventory/reorder-form.html",
  get_my_plan: "ui://stockroom-inventory/my-plan.html",
} as const;

const MCP_APP_MIME = "text/html;profile=mcp-app";

let me: Connection;

beforeAll(async () => {
  me = await connect({ email: uniqueEmail("widgets"), name: "Widget Tester" });
  expect(await seedCompany(me.orgId)).toBe(12);
});

describe("tool to screen linkage", () => {
  it("each screen tool names its ui:// resource in _meta.ui.resourceUri", async () => {
    const tools = (await rpc(me.token, "tools/list")).result.tools as Array<{ name: string; _meta?: { ui?: { resourceUri?: string } } }>;
    for (const [name, uri] of Object.entries(SCREENS)) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?._meta?.ui?.resourceUri, name).toBe(uri);
    }
    // create_purchase_order has no screen of its own: the reorder form calls it.
    expect(tools.find((t) => t.name === "create_purchase_order")?._meta?.ui).toBeUndefined();
  });

  it("lists every screen as a resource with the MCP Apps type", async () => {
    const resources = (await rpc(me.token, "resources/list")).result.resources as Array<{ uri: string; mimeType?: string }>;
    for (const uri of Object.values(SCREENS)) {
      expect(resources.find((r) => r.uri === uri)?.mimeType, uri).toBe(MCP_APP_MIME);
    }
  });
});

describe("the pages", () => {
  for (const uri of Object.values(SCREENS)) {
    it(`${uri} is one self-contained page that asks for no network`, async () => {
      const contents = (await rpc(me.token, "resources/read", { uri }, uri)).result.contents as Array<{ uri: string; mimeType: string; text: string; _meta?: { ui?: { csp?: Record<string, string[]> } } }>;
      expect(contents).toHaveLength(1);
      const [page] = contents;
      expect(page.mimeType).toBe(MCP_APP_MIME);
      expect(page.text).toMatch(/^<!doctype html>/i);
      // Everything inlined: no script or stylesheet loaded from anywhere.
      expect(page.text).not.toMatch(/<script[^>]+src=/i);
      expect(page.text).not.toMatch(/<link[^>]+rel="stylesheet"/i);
      expect(page._meta?.ui?.csp).toEqual({ connectDomains: [], resourceDomains: [] });
      // Standard MCP Apps only: no ChatGPT-only bridge.
      expect(page.text).not.toContain("window.openai");
      // Small enough to load quickly in a chat (React + the ext-apps SDK).
      expect(page.text.length).toBeLessThan(600_000);
    });
  }
});

describe("a text answer behind every screen", () => {
  it("list_stock still answers in text, with the data in structuredContent for the table", async () => {
    const reply = await callTool(me.token, "list_stock", { page_size: 5 });
    expect(reply.result.content[0].text).toContain("product(s) match");
    expect(reply.result.structuredContent.rows).toHaveLength(5);
    expect(reply.result.structuredContent).toMatchObject({ total: 12, has_more: true });
    // Lowest stock first: the out-of-stock product leads.
    expect(reply.result.structuredContent.rows[0].status).toBe("out");
  });

  it("the dashboard answers in text too, with only the panels asked for", async () => {
    const reply = await callTool(me.token, "show_inventory_dashboard", { panels: ["kpis", "awaiting_approval"] });
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.structuredContent.panels.map((p: { kind: string }) => p.kind)).toEqual(["kpis", "awaiting_approval"]);
    expect(reply.result.content[0].text).toContain("PO-1003");
  });

  it("open_reorder_form says what to do when no form is shown, and orders nothing", async () => {
    const count = async () => (await callTool(me.token, "list_purchase_orders", { status: "all" })).result.structuredContent.purchase_orders.length;
    const before = await count();
    const reply = await callTool(me.token, "open_reorder_form");
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.content[0].text).toContain("call create_purchase_order");
    const { suppliers } = reply.result.structuredContent;
    expect(suppliers.length).toBeGreaterThan(0);
    // Products already on order (PO-1002, PO-1003) are not suggested again.
    const skus = suppliers.flatMap((g: { items: Array<{ sku: string }> }) => g.items.map((i) => i.sku));
    expect(skus).not.toContain("SHO-RUN-44");
    // No supplier emails in the payload.
    expect(JSON.stringify(reply.result.structuredContent)).not.toContain("@");
    expect(await count()).toBe(before);
  });

  it("the form's create_purchase_order call records a PO at catalog costs", async () => {
    const form = (await callTool(me.token, "open_reorder_form")).result.structuredContent;
    const group = form.suppliers[0];
    const item = group.items[0];
    const reply = await callTool(me.token, "create_purchase_order", { supplier: group.supplier, items: [{ sku: item.sku, quantity: 2 }] });
    expect(reply.result.isError, reply.result.content[0].text).toBeFalsy();
    expect(reply.result.structuredContent.total).toBeCloseTo(item.unit_cost * 2, 2);
  });
});
