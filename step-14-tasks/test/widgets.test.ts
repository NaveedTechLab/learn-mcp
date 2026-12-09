import { beforeAll, describe, expect, it } from "vitest";
import { callTool, connect, type Connection, rpc, seedCompany, uniqueEmail } from "./helpers";

// ---------------------------------------------------------------------------
// Step 09: MCP Apps widgets. Each screen tool points to a ui:// resource,
// the resource is one self-contained page that fetches nothing, and every
// tool still answers in text for clients that show no screens (lesson 20.9).
// ---------------------------------------------------------------------------

const SCREENS = {
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  open_order_form: "ui://stockroom/order-form.html",
} as const;

const MCP_APP_MIME = "text/html;profile=mcp-app";

let me: Connection;

beforeAll(async () => {
  me = await connect({ email: uniqueEmail("widgets"), name: "Widget Tester" });
  expect(await seedCompany(me.orgId)).toBe(125);
});

describe("tool to screen linkage", () => {
  it("each screen tool names its ui:// resource in _meta.ui.resourceUri", async () => {
    const tools = (await rpc(me.token, "tools/list")).result.tools as Array<{ name: string; _meta?: { ui?: { resourceUri?: string } } }>;
    for (const [name, uri] of Object.entries(SCREENS)) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?._meta?.ui?.resourceUri, name).toBe(uri);
    }
    // create_order has no screen of its own: the order form calls it.
    expect(tools.find((t) => t.name === "create_order")?._meta?.ui).toBeUndefined();
  });

  it("lists the three screens as resources with the MCP Apps type", async () => {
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
  it("list_orders still answers in text, with the data in structuredContent for the table", async () => {
    const reply = await callTool(me.token, "list_orders", { page_size: 5 });
    expect(reply.result.content[0].text).toContain("order(s) match");
    expect(reply.result.structuredContent.orders).toHaveLength(5);
  });

  it("get_sales_summary answers in text, with at most the requested rows for the chart", async () => {
    const reply = await callTool(me.token, "get_sales_summary", { group_by: "product", limit: 5 });
    expect(reply.result.content[0].text).toContain("revenue");
    expect(reply.result.structuredContent.groups.length).toBeLessThanOrEqual(5);
  });

  it("open_order_form says what to do when no form is shown, and saves nothing", async () => {
    const before = (await callTool(me.token, "list_orders", { page_size: 1 })).result.structuredContent.matching.orders;
    const reply = await callTool(me.token, "open_order_form", { customer: "Karachi Sports Mart" });
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.content[0].text).toContain("call create_order");
    const { customers, products } = reply.result.structuredContent;
    expect(customers.length).toBeGreaterThan(0);
    expect(customers.length).toBeLessThanOrEqual(50);
    expect(products.length).toBeLessThanOrEqual(50);
    // Names and prices only: no emails or order history in the payload.
    expect(JSON.stringify(reply.result.structuredContent)).not.toContain("@");
    const after = (await callTool(me.token, "list_orders", { page_size: 1 })).result.structuredContent.matching.orders;
    expect(after).toBe(before);
  });

  it("the form's create_order call records an order at catalog prices", async () => {
    const form = (await callTool(me.token, "open_order_form")).result.structuredContent;
    const product = form.products[0];
    const reply = await callTool(me.token, "create_order", { customer: form.customers[0].name, items: [{ product: product.name, quantity: 2 }] });
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.structuredContent.total).toBeCloseTo(product.list_price * 2, 2);
  });
});
