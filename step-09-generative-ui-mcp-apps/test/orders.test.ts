import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { connect, rpc as rpcAs, seedCompany, sql, uniqueEmail } from "./helpers";

// list_orders, get_order, get_sales_summary and create_order, through the
// Worker, against the test Postgres as the connector role.
let token = "";
let orgId = "";
beforeAll(async () => {
  ({ token, orgId } = await connect({ email: uniqueEmail("orders"), name: "Orders Tester" }));
  expect(await seedCompany(orgId)).toBe(125);
});

const call = (name: string, args: Record<string, unknown> = {}) => rpcAs(token, "tools/call", { name, arguments: args }, name);
const ok = async (name: string, args: Record<string, unknown> = {}) => {
  const reply = await call(name, args);
  expect(reply.result?.isError, reply.result?.content?.[0]?.text ?? JSON.stringify(reply)).toBeFalsy();
  return reply.result.structuredContent;
};
const fails = async (name: string, args: Record<string, unknown>) => {
  const reply = await call(name, args);
  // Either the input schema refused it (JSON-RPC error) or the tool did (isError).
  const text: string = reply.error?.message ?? (reply.result?.isError ? reply.result.content[0].text : "");
  expect(text, JSON.stringify(reply)).toBeTruthy();
  return text;
};
const orderCount = () => sql(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n);

describe("list_orders", () => {
  it("pages through every order once, newest first, with a total that stays the same", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await ok("list_orders", { page_size: 50, ...(cursor ? { cursor } : {}) });
      expect(page.matching.orders).toBe(125);
      seen.push(...page.orders.map((o: { order_no: string }) => o.order_no));
      cursor = page.next_cursor ?? undefined;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(125);
    expect(new Set(seen).size).toBe(125);
  });

  it("puts the cursor value in the text as well, for clients that show the model only the text", async () => {
    const reply = await call("list_orders", { page_size: 5 });
    const cursor = reply.result.structuredContent.next_cursor as string;
    expect(cursor).toBeTruthy();
    expect(reply.result.content[0].text).toContain(`next_cursor: ${cursor}`);
    // The cursor copied from the text gives page 2, with no overlap.
    const page2 = await ok("list_orders", { page_size: 5, cursor });
    const page1 = reply.result.structuredContent.orders.map((o: { order_no: string }) => o.order_no);
    expect(page2.orders.map((o: { order_no: string }) => o.order_no).filter((n: string) => page1.includes(n))).toEqual([]);
  });

  it("filters by customer, product and date, and keeps the page small", async () => {
    const karachi = await ok("list_orders", { customer: "karachi", page_size: 5 });
    expect(karachi.orders).toHaveLength(5);
    expect(karachi.matching.orders).toBe(40);
    for (const o of karachi.orders) expect(o.customer).toBe("Karachi Sports Mart");

    const november = await ok("list_orders", { from: "2026-11-01", to: "2026-11-30", page_size: 50 });
    for (const o of november.orders) expect(o.order_date.startsWith("2026-11")).toBe(true);

    const bats = await ok("list_orders", { product: "Cricket Bat", page_size: 1 });
    expect(bats.matching.orders).toBeGreaterThan(0);
  });

  it("treats % and _ in a filter as plain text, not wildcards", async () => {
    const page = await ok("list_orders", { customer: "%%" });
    expect(page.matching.orders).toBe(0);
  });

  it("refuses a forged cursor with a recoverable message", async () => {
    const text = await fails("list_orders", { cursor: "not-a-cursor" });
    expect(text).toContain("without a cursor");
  });

  it("matches get_sales_summary's total revenue", async () => {
    const page = await ok("list_orders", { page_size: 1 });
    const summary = await ok("get_sales_summary", { group_by: "month" });
    expect(page.matching.revenue).toBeCloseTo(summary.totals.revenue, 2);
  });
});

describe("get_sales_summary", () => {
  it("totals by month add up to the overall total", async () => {
    const s = await ok("get_sales_summary", { group_by: "month" });
    expect(s.groups).toHaveLength(12);
    const sum = s.groups.reduce((n: number, g: { revenue: number }) => n + g.revenue, 0);
    expect(sum).toBeCloseTo(s.totals.revenue, 2);
    expect(s.totals.orders).toBe(125);
  });

  it("ranks customers and products, limited, for a date range", async () => {
    const customers = await ok("get_sales_summary", { group_by: "customer", limit: 3 });
    expect(customers.groups).toHaveLength(3);
    expect(customers.groups[0].customer).toBe("Lahore Traders Ltd");
    const november = await ok("get_sales_summary", { group_by: "product", from: "2026-11-01", to: "2026-11-30", limit: 5 });
    expect(november.groups.length).toBeLessThanOrEqual(5);
    expect(november.totals.orders).toBeLessThan(125);
  });
});

describe("get_order and create_order", () => {
  it("records an order and its lines in one go, at today's catalog price", async () => {
    const before = await orderCount();
    const order = await ok("create_order", {
      customer: "orders@karachisportsmart.example",
      items: [
        { product: "Cricket Bat (English Willow)", quantity: 2 },
        { product: "hockey stick (composite)", quantity: 1 },
      ],
      order_date: "2026-12-01",
    });
    expect(order.order_no).toMatch(/^SO-\d{4,}$/);
    expect(order.customer).toBe("Karachi Sports Mart");
    // unit_price is copied from products.list_price (4950 and 7200 in the demo catalog).
    expect(order.lines).toEqual([
      { product: "Cricket Bat (English Willow)", quantity: 2, unit_price: 4950, line_total: 9900 },
      { product: "Hockey Stick (Composite)", quantity: 1, unit_price: 7200, line_total: 7200 },
    ]);
    expect(order.total).toBe(17100);
    expect(await orderCount()).toBe(before + 1);

    // It shows up first in list_orders and in get_order, marked as created in chat.
    const first = await ok("list_orders", { page_size: 1 });
    expect(first.orders[0].order_no).toBe(order.order_no);
    const fetched = await ok("get_order", { order_no: order.order_no.toLowerCase() });
    expect(fetched).toMatchObject({ order_no: order.order_no, created_in_chat: true, total: 17100 });

    // Who created it is stored, from the token.
    const createdBy = await sql(async (c) => (await c.query<{ created_by: string }>("SELECT created_by FROM orders WHERE org_id = $1 AND order_no = $2", [orgId, order.order_no])).rows[0].created_by);
    expect(createdBy).toBeTruthy();
  });

  it("refuses bad input clearly, and creates nothing", async () => {
    const before = await orderCount();
    expect(await fails("create_order", { customer: "Nobody Such", items: [{ product: "Cricket Bat (English Willow)", quantity: 1 }] })).toContain("No customer named");
    expect(await fails("create_order", { customer: "Karachi Sports Mart", items: [{ product: "Flying Carpet", quantity: 1 }] })).toContain("Your catalog:");
    await fails("create_order", { customer: "Karachi Sports Mart", items: [{ product: "Cricket Bat (English Willow)", quantity: 0 }] });
    await fails("create_order", { customer: "Karachi Sports Mart", items: [] });
    await fails("create_order", {
      customer: "Karachi Sports Mart",
      items: [{ product: "Cricket Bat (English Willow)", quantity: 1 }, { product: "cricket bat (english willow)", quantity: 2 }],
    });
    expect(await fails("create_order", { customer: "Karachi Sports Mart", items: [{ product: "Cricket Bat (English Willow)", quantity: 1 }], order_date: "2999-01-01" })).toContain("future");
    await fails("create_order", { customer: "Karachi Sports Mart", items: [{ product: "Cricket Bat (English Willow)", quantity: 1 }], order_date: "2026-02-30" });
    expect(await orderCount()).toBe(before);
  });

  it("rolls back the header when a later step fails (all or nothing)", async () => {
    const before = await orderCount();
    await expect(
      forTenant(env.HYPERDRIVE.connectionString, orgId, async (client) => {
        await client.query("INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-8888', 1, '2026-12-01')", [orgId]);
        // A line for a product that does not exist: the foreign key fails.
        await client.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 999999, 999999, 1, 1)", [orgId]);
      }),
    ).rejects.toThrow();
    expect(await orderCount()).toBe(before);
  });

  it("says 'not found' for a missing order", async () => {
    expect(await fails("get_order", { order_no: "SO-99999" })).toBe("Order SO-99999 was not found. Check the number with list_orders.");
  });
});
