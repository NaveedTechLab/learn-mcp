import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { tenantKey } from "../../src/tenant";
import { BASE, callTool, connect, type Connection, db, makeDedicated, rpc, rpcRaw, seedCompany, sql, sqlDedicated, uniqueEmail, callConfirmed } from "../helpers";

// ---------------------------------------------------------------------------
// The cross-tenant suite (book lessons 18.13 and 19.12). Two companies:
//   A  shared tier:    the demo sales, in the SHARED database
//   B  dedicated tier: a few rows of its own, in its own DEDICATED database
// Every test acts as one company and tries to reach the other. Every attempt
// must fail. (test/matrix.test.ts plants bugs to prove checks like these can
// fail; the "WHERE removed" test below is the same idea for the router.)
// ---------------------------------------------------------------------------

const A_MARKERS = ["Karachi Sports Mart", "SO-1001"];
const B_MARKERS = ["Enterprise Only Retail", "SO-8001"];

let a: Connection & { email: string };
let b: Connection & { email: string };

const text = (reply: { result: { content: Array<{ text: string }> } }) => reply.result.content.map((c) => c.text).join("\n");

/** A browser: signs up on the server's own pages and keeps the session cookie. */
async function browserSignUp(email: string, name: string) {
  const jar = new Map<string, string>();
  const send = async (path: string, body: unknown) => {
    const res = await exports.default.fetch(`${BASE}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", origin: BASE, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") },
      body: JSON.stringify(body),
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const eq = pair.indexOf("=");
      jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return res;
  };
  const res = await send("/sign-up/email", { email, name, password: "correct-horse-battery-staple" });
  expect(res.status, await res.clone().text()).toBe(200);
  return send;
}

const invitationIdFrom = (acceptUrl: string) => new URL(acceptUrl).searchParams.get("id") as string;

beforeAll(async () => {
  const aEmail = uniqueEmail("tenant-a");
  const bEmail = uniqueEmail("tenant-b");
  a = { ...(await connect({ email: aEmail, name: "Tenant A" })), email: aEmail };
  b = { ...(await connect({ email: bEmail, name: "Tenant B" })), email: bEmail };

  // A: shared tier, the demo sales in the shared database.
  expect(await seedCompany(a.orgId)).toBe(125);

  // B: dedicated tier. Its placement goes in the SHARED database's tenants
  // table; its business rows go ONLY in the dedicated database.
  await makeDedicated(b.orgId);
  await sqlDedicated(async (c) => {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [b.orgId]);
    await c.query("INSERT INTO categories (org_id, category_id, code, name) VALUES ($1, 1, 'ENT', 'Enterprise Gear')", [b.orgId]);
    await c.query("INSERT INTO products (org_id, product_id, name, category_id, list_price) VALUES ($1, 1, 'Enterprise Widget', 1, 5000)", [b.orgId]);
    await c.query("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, 'Enterprise Only Retail', 'buyer@enterprise.example', 'Islamabad')", [b.orgId]);
    await c.query("INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 1, 'SO-8001', 1, '2026-11-20')", [b.orgId]);
    await c.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 1, 4, 5000)", [b.orgId]);
    await c.query("COMMIT");
  });
});

describe("the tenant router: each company reaches its own database", () => {
  it("shows each company only its own orders", async () => {
    const aOrders = text(await callTool(a.token, "list_orders", { page_size: 50 }));
    const bOrders = text(await callTool(b.token, "list_orders", { page_size: 50 }));
    for (const m of A_MARKERS) expect(bOrders).not.toContain(m);
    for (const m of B_MARKERS) expect(aOrders).not.toContain(m);
    expect(aOrders).toContain("Karachi Sports Mart");
    expect(bOrders).toContain("SO-8001");
  });

  it("B's rows exist only in the dedicated database, and A's only in the shared one", async () => {
    // As the superuser, which bypasses row-level security: the raw truth.
    const inShared = await sql(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [b.orgId])).rows[0].n);
    const inDedicated = await sqlDedicated(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [a.orgId])).rows[0].n);
    expect({ inShared, inDedicated }).toEqual({ inShared: 0, inDedicated: 0 });
    // So the SO-8001 that B's tool returned can only have come from the dedicated database.
  });

  it("a company created on the dedicated tier gets the same schema there (same migrations)", async () => {
    const names = async (q: typeof sql) => (await q(async (c) => (await c.query<{ filename: string }>("SELECT filename FROM schema_migrations ORDER BY 1")).rows)).map((r) => r.filename);
    expect(await names(sqlDedicated)).toEqual(await names(sql));
  });
});

describe("widgets (step 09): each screen gets only the caller's company", () => {
  it("the order form lists only the caller's own customers and products", async () => {
    const aForm = await callTool(a.token, "open_order_form");
    const bForm = await callTool(b.token, "open_order_form");
    const aJson = JSON.stringify(aForm.result.structuredContent);
    const bJson = JSON.stringify(bForm.result.structuredContent);
    expect(aJson).toContain("Karachi Sports Mart");
    expect(aJson).not.toContain("Enterprise");
    expect(bForm.result.structuredContent).toEqual({
      customers: [{ name: "Enterprise Only Retail", city: "Islamabad" }],
      products: [{ name: "Enterprise Widget", list_price: 5000 }],
    });
    expect(bJson).not.toContain("Karachi Sports Mart");
  });

  it("a widget's callback is checked like any call: B's form can't order for A's customer", async () => {
    // What the order form sends with callServerTool, but with A's names typed
    // in: the server looks them up in B's company only, and refuses.
    const reply = await callTool(b.token, "create_order", { customer: "Karachi Sports Mart", items: [{ product: "Enterprise Widget", quantity: 1 }] });
    expect(reply.result.isError).toBe(true);
    expect(text(reply)).toContain("No order was created");
    expect(text(reply)).not.toContain("Karachi Sports Mart (");
  });

  it("the table's next-page call with a cursor still shows only the caller's orders", async () => {
    const first = await callTool(a.token, "list_orders", { page_size: 5 });
    const cursor = first.result.structuredContent.next_cursor as string;
    // B replays A's cursor, as a tampered widget might: B still sees only B.
    const replay = await callTool(b.token, "list_orders", { page_size: 5, cursor });
    for (const m of A_MARKERS) expect(text(replay)).not.toContain(m);
  });
});

describe("guessed ids and names", () => {
  it("refuses another company's order by number, the same way as a missing order", async () => {
    const aAsksForB = await callTool(a.token, "get_order", { order_no: "SO-8001" });
    expect(aAsksForB.result.isError).toBe(true);
    expect(text(aAsksForB)).toContain("was not found");
    // SO-1001 also exists in the dedicated database, but for the demo
    // company: row-level security there hides it from B.
    const bAsksForA = await callTool(b.token, "get_order", { order_no: "SO-1001" });
    expect(bAsksForA.result.isError).toBe(true);
    expect(text(bAsksForA)).toContain("was not found");
  });

  it("has no resource URI or prompt that names a company", async () => {
    for (const [method, params] of [
      ["resources/read", { uri: `note://org/${b.orgId}/1` }],
      ["resources/read", { uri: `stockroom://org/${b.orgId}/settings` }],
      ["prompts/get", { name: "summarize_notes", arguments: { org_id: b.orgId } }],
    ] as const) {
      const { body } = await rpcRaw(a.token, method, params);
      expect(body?.result, `${method} ${JSON.stringify(params)}`).toBeUndefined();
      expect(body?.error, method).toBeTruthy();
    }
  });

  it("ignores a tool argument that names another company", async () => {
    // The schemas have no org_id field; an extra one is dropped, never used.
    const reply = await callTool(a.token, "list_orders", { org_id: b.orgId, company: b.orgId, page_size: 50 });
    expect(text(reply)).not.toContain("SO-8001");
    const settings = await callConfirmed(a.token, "update_company_settings", { currency: "EUR", org_id: b.orgId });
    expect(settings.result.isError).toBeFalsy();
    const bSettings = await callTool(b.token, "get_company_settings");
    expect(bSettings.result.structuredContent.currency).toBe("PKR");
  });

  it("no tool takes a company or user id as input", async () => {
    const reply = await rpc(a.token, "tools/list");
    const tools = reply.result.tools as Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>;
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["list_my_companies", "get_company_settings", "update_company_settings", "invite_member", "remove_member"]));
    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema.properties ?? {}).map((p) => p.toLowerCase());
      expect(props.filter((p) => p.includes("org") || p.includes("user") || p.includes("company") || p.includes("tenant")), tool.name).toEqual([]);
    }
  });
});

describe("KV keys and the settings cache", () => {
  it("caches each company's settings under its own org:<orgId>: key", async () => {
    await callConfirmed(a.token, "update_company_settings", { currency: "USD", sales_threshold: 1234 });
    const aRead = await callTool(a.token, "get_company_settings");
    const bRead = await callTool(b.token, "get_company_settings");
    expect(aRead.result.structuredContent).toMatchObject({ currency: "USD", sales_threshold: 1234, is_default: false });
    expect(bRead.result.structuredContent).toMatchObject({ currency: "PKR", is_default: true });

    const keys = (await env.KV.list()).keys.map((k) => k.name);
    expect(keys).toEqual(expect.arrayContaining([tenantKey(a, "settings"), tenantKey(b, "settings")]));
    for (const k of keys) expect(k, k).toMatch(/^org:[A-Za-z0-9_.-]+:/);
    expect(keys).not.toContain("settings");
  });

  it("clears the cache on update, so the next read is fresh", async () => {
    await callTool(a.token, "get_company_settings"); // fills the cache
    await callConfirmed(a.token, "update_company_settings", { fiscal_year_start: 1 });
    expect(await env.KV.get(tenantKey(a, "settings"))).toBeNull();
    const fresh = await callTool(a.token, "get_company_settings");
    expect(fresh.result.structuredContent.fiscal_year_start).toBe(1);
  });

  it("stores B's settings in B's own (dedicated) database", async () => {
    await callConfirmed(b.token, "update_company_settings", { currency: "AED" });
    const where = {
      shared: await sql(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1", [b.orgId])).rows[0].n),
      dedicated: await sqlDedicated(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1", [b.orgId])).rows[0].n),
    };
    expect(where).toEqual({ shared: 0, dedicated: 1 });
  });
});

describe("row-level security still holds when a query forgets its WHERE", () => {
  // The query below has NO org_id filter at all: the planted bug.
  const unfiltered = "SELECT org_id, order_no FROM orders";

  it("on the shared database, A sees only A, and B (whose data is elsewhere) sees nothing", async () => {
    const asA = await forTenant(env.HYPERDRIVE.connectionString, a.orgId, async (c) => (await c.query<{ org_id: string }>(unfiltered)).rows, { readOnly: true });
    expect(asA.length).toBeGreaterThan(0);
    expect(new Set(asA.map((r) => r.org_id))).toEqual(new Set([a.orgId]));
    const asB = await forTenant(env.HYPERDRIVE.connectionString, b.orgId, async (c) => (await c.query(unfiltered)).rows, { readOnly: true });
    expect(asB).toEqual([]);
  });

  it("on the dedicated database, A sees nothing and B sees only B", async () => {
    const asA = await forTenant(env.HYPERDRIVE_ENTERPRISE.connectionString, a.orgId, async (c) => (await c.query(unfiltered)).rows, { readOnly: true });
    expect(asA).toEqual([]);
    const asB = await forTenant(env.HYPERDRIVE_ENTERPRISE.connectionString, b.orgId, async (c) => (await c.query<{ org_id: string; order_no: string }>(unfiltered)).rows, { readOnly: true });
    expect(asB).toEqual([{ org_id: b.orgId, order_no: "SO-8001" }]);
  });

  it("the connector can read its own placement but never change it", async () => {
    await expect(
      forTenant(env.HYPERDRIVE.connectionString, a.orgId, (c) => c.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')", [a.orgId])),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("switching companies", () => {
  it("can't choose a company the user does not belong to", async () => {
    // Give A's user a second company, so sign-in shows the company picker.
    const otherOrg = `org-${crypto.randomUUID()}`;
    await db().prepare("INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'A Side Business', ?, ?)").bind(otherOrg, otherOrg, new Date().toISOString()).run();
    await db().prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)").bind(crypto.randomUUID(), otherOrg, a.userId, new Date().toISOString()).run();
    // Picking B's company is refused by the sign-in, so no token for B is ever issued.
    await expect(connect({ email: a.email, name: "Tenant A", signIn: true, chooseOrg: b.orgId })).rejects.toThrow(/set-active refused/);
    // Picking a company A does belong to works, and the token speaks for it alone.
    const side = await connect({ email: a.email, name: "Tenant A", signIn: true, chooseOrg: otherOrg });
    expect(side.orgId).toBe(otherOrg);
    const mine = await callTool(side.token, "list_my_companies");
    expect(mine.result.structuredContent.companies).toHaveLength(2);
    expect(mine.result.structuredContent.companies.find((c: { current: boolean }) => c.current).name).toBe("A Side Business");
    expect(text(mine)).toContain("disconnect this connector, connect again");
  });

  it("a token whose company claim was edited is refused (the signature no longer matches)", async () => {
    const [h, p, s] = a.token.split(".");
    const claims = JSON.parse(atob(p.replaceAll("-", "+").replaceAll("_", "/")));
    claims["https://stockroom.example/org_id"] = b.orgId;
    const forged = [h, btoa(JSON.stringify(claims)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""), s].join(".");
    const { response } = await rpcRaw(forged, "tools/list");
    expect(response.status).toBe(401);
  });
});

describe("a company's life: invite, accept, roles, remove", () => {
  const memberEmail = uniqueEmail("tenant-a-member");
  let member: Connection;

  it("only an admin can invite; the invitee accepts with the SAME email, and no one else can", async () => {
    const invite = await callTool(a.token, "invite_member", { email: memberEmail, role: "member" });
    expect(invite.result.isError, text(invite)).toBeFalsy();
    const id = invitationIdFrom(invite.result.structuredContent.accept_url);
    expect(invite.result.structuredContent.accept_url).toContain("/accept-invitation?id=");

    // Asking again returns the same open invitation.
    const again = await callTool(a.token, "invite_member", { email: memberEmail });
    expect(invitationIdFrom(again.result.structuredContent.accept_url)).toBe(id);

    // Someone else, signed in with a different email, can't use the link.
    const stranger = await browserSignUp(uniqueEmail("stranger"), "Stranger");
    const refused = await stranger("/organization/accept-invitation", { invitationId: id });
    expect(refused.status).toBeGreaterThanOrEqual(400);

    // The invitee can.
    const invitee = await browserSignUp(memberEmail, "Tenant A Member");
    const accepted = await invitee("/organization/accept-invitation", { invitationId: id });
    expect(accepted.status, await accepted.clone().text()).toBe(200);

    member = await connect({ email: memberEmail, name: "Tenant A Member", signIn: true, chooseOrg: a.orgId });
    expect(member.orgId).toBe(a.orgId);
    expect(text(await callTool(member.token, "list_orders", { page_size: 5 }))).toContain("order(s) match");
  });

  it("a member can read but not change settings, invite or remove (403)", async () => {
    for (const [tool, args] of [
      ["update_company_settings", { currency: "GBP" }],
      ["invite_member", { email: uniqueEmail("nope") }],
      ["remove_member", { email: a.email }],
      ["list_company_members", {}],
    ] as const) {
      const reply = await callConfirmed(member.token, tool, args);
      expect(reply.result.isError, tool).toBe(true);
      expect(text(reply), tool).toContain("403 Forbidden");
    }
    expect((await callTool(member.token, "get_company_settings")).result.isError).toBeFalsy();
  });

  it("a demoted admin loses admin tools on the next call", async () => {
    await db().prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(a.userId, a.orgId).run();
    try {
      const reply = await callConfirmed(a.token, "update_company_settings", { currency: "GBP" });
      expect(reply.result.isError).toBe(true);
      expect(text(reply)).toContain("403 Forbidden");
    } finally {
      await db().prepare("UPDATE member SET role = 'admin' WHERE userId = ? AND organizationId = ?").bind(a.userId, a.orgId).run();
    }
  });

  it("an admin can't remove a person from another company, or themself", async () => {
    const other = await callConfirmed(a.token, "remove_member", { email: b.email });
    expect(other.result.isError).toBe(true);
    expect(text(other)).toContain("not a member of this company");
    const self = await callConfirmed(a.token, "remove_member", { email: a.email });
    expect(self.result.isError).toBe(true);
    // B is untouched.
    expect((await rpcRaw(b.token, "tools/list")).response.status).toBe(200);
  });

  it("a removed member loses access on the very next call, while their own company still works", async () => {
    const removed = await callConfirmed(a.token, "remove_member", { email: memberEmail });
    expect(removed.result.isError, text(removed)).toBeFalsy();
    const { response, text: body } = await rpcRaw(member.token, "tools/call", { name: "list_orders", arguments: {} });
    expect(response.status).toBe(403);
    expect(body).toContain("no longer a member");
    // They still have their own personal company.
    const own = await connect({ email: memberEmail, name: "Tenant A Member", signIn: true });
    expect(own.orgId).not.toBe(a.orgId);
    expect((await rpcRaw(own.token, "tools/list")).response.status).toBe(200);
  });
});
