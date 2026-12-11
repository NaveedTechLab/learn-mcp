import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { tenantKey } from "../../src/tenant";
import { BASE, callConfirmed, callTool, connect, type Connection, db, rpc, rpcRaw, seedCompany, sql, uniqueEmail } from "../helpers";

// ---------------------------------------------------------------------------
// The cross-tenant suite (book lessons 18.13 and 19.12). Two companies on the
// shared database, kept apart by row-level security:
//   A  the sample sports distributor (Karachi)
//   B  the sample grocery retailer (Lahore)
// Every test acts as one company and tries to reach the other. Every attempt
// must fail. (test/matrix.test.ts plants bugs to prove checks like these can fail.)
// ---------------------------------------------------------------------------

const A_MARKERS = ["Sialkot Sports Works", "Cricket Bat"];
const B_MARKERS = ["Punjab Rice Traders", "Basmati Rice"];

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
  expect(await seedCompany(a.orgId, "distributor")).toBe(12);
  expect(await seedCompany(b.orgId, "retailer")).toBe(12);
});

describe("each company sees only its own stockroom", () => {
  it("stock, suppliers and purchase orders show only the caller's company", async () => {
    for (const [me, mine, theirs] of [[a, A_MARKERS, B_MARKERS], [b, B_MARKERS, A_MARKERS]] as const) {
      const all = [
        text(await callTool(me.token, "list_stock", { page_size: 50 })),
        text(await callTool(me.token, "list_suppliers")),
        text(await callTool(me.token, "list_purchase_orders", { status: "all" })),
        text(await callTool(me.token, "get_purchase_order", { po_no: "PO-1003" })),
      ].join("\n");
      for (const m of mine) expect(all).toContain(m);
      for (const m of theirs) expect(all, `leak of ${m}`).not.toContain(m);
    }
  });

  it("the same PO number in two companies is two different orders", async () => {
    const aPo = await callTool(a.token, "get_purchase_order", { po_no: "PO-1003" });
    const bPo = await callTool(b.token, "get_purchase_order", { po_no: "PO-1003" });
    expect(aPo.result.structuredContent.supplier).toBe("Karachi Footwear Co");
    expect(bPo.result.structuredContent.supplier).toBe("Multan Spice House");
  });
});

describe("screens (MCP Apps): each gets only the caller's company", () => {
  it("the reorder form and the dashboard list only the caller's own products", async () => {
    const aForm = JSON.stringify((await callTool(a.token, "open_reorder_form")).result.structuredContent);
    const bForm = JSON.stringify((await callTool(b.token, "open_reorder_form")).result.structuredContent);
    expect(aForm).toContain("Hockey Stick");
    expect(bForm).toContain("Bath Towel");
    for (const m of B_MARKERS) expect(aForm).not.toContain(m);
    for (const m of A_MARKERS) expect(bForm).not.toContain(m);
    const bDash = JSON.stringify((await callTool(b.token, "show_inventory_dashboard", { panels: ["kpis", "low_stock", "open_purchase_orders", "recent_movements"] })).result);
    for (const m of ["Running Shoes", "Hockey Stick", "Sialkot"]) expect(bDash).not.toContain(m);
  });

  it("a widget's callback is checked like any call: B's form can't order from A's supplier", async () => {
    // What the reorder form sends with callServerTool, with A's supplier typed in.
    const reply = await callTool(b.token, "create_purchase_order", { supplier: "Sialkot Sports Works", items: [{ sku: "RICE-BAS-5", quantity: 1 }] });
    expect(reply.result.isError).toBe(true);
    expect(text(reply)).toContain("Nothing was created");
  });

  it("the card's Approve button for another company's PO number acts on the caller's own order only", async () => {
    // B approves "PO-1003": that is B's OWN PO-1003. A's PO-1003 stays waiting.
    const approved = await callTool(b.token, "approve_purchase_order", { po_no: "PO-1003" });
    expect(approved.result.isError, text(approved)).toBeFalsy();
    expect(approved.result.structuredContent.supplier).toBe("Multan Spice House");
    const aPo = await callTool(a.token, "get_purchase_order", { po_no: "PO-1003" });
    expect(aPo.result.structuredContent.status).toBe("pending_approval");
  });
});

describe("guessed ids and names", () => {
  it("refuses another company's product by SKU, the same way as a missing one", async () => {
    const aAsksForB = await callTool(a.token, "get_product", { sku: "RICE-BAS-5" });
    expect(aAsksForB.result.isError).toBe(true);
    expect(text(aAsksForB)).toContain("No product with SKU RICE-BAS-5 in your company");
    const bChangesA = await callTool(b.token, "record_stock_change", { sku: "CRK-BAT-01", change: -5, reason: "lost" });
    expect(bChangesA.result.isError).toBe(true);
    const aStock = await callTool(a.token, "get_product", { sku: "CRK-BAT-01" });
    expect(aStock.result.structuredContent.movements.some((m: { reason: string }) => m.reason.startsWith("lost"))).toBe(false);
  });

  it("has no resource URI or prompt that names a company", async () => {
    for (const [method, params] of [
      ["resources/read", { uri: `note://org/${b.orgId}/1` }],
      ["resources/read", { uri: `stockroom://org/${b.orgId}/settings` }],
      ["prompts/get", { name: "weekly_stock_check", arguments: { org_id: b.orgId } }],
    ] as const) {
      const { body } = await rpcRaw(a.token, method, params);
      expect(body?.result, `${method} ${JSON.stringify(params)}`).toBeUndefined();
      expect(body?.error, method).toBeTruthy();
    }
  });

  it("ignores a tool argument that names another company", async () => {
    // The schemas have no org_id field; an extra one is dropped, never used.
    const reply = await callTool(a.token, "list_stock", { org_id: b.orgId, company: b.orgId, page_size: 50 });
    for (const m of B_MARKERS) expect(text(reply)).not.toContain(m);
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
    await callConfirmed(a.token, "update_company_settings", { currency: "USD", po_approval_threshold: 1234 });
    const aRead = await callTool(a.token, "get_company_settings");
    const bRead = await callTool(b.token, "get_company_settings");
    expect(aRead.result.structuredContent).toMatchObject({ currency: "USD", po_approval_threshold: 1234, is_default: false });
    expect(bRead.result.structuredContent).toMatchObject({ currency: "PKR", is_default: true });

    const keys = (await env.KV.list()).keys.map((k) => k.name);
    expect(keys).toEqual(expect.arrayContaining([tenantKey(a, "settings"), tenantKey(b, "settings")]));
    for (const k of keys) expect(k, k).toMatch(/^org:[A-Za-z0-9_.-]+:/);
    expect(keys).not.toContain("settings");
  });

  it("clears the cache on update, so the next read is fresh", async () => {
    await callTool(a.token, "get_company_settings"); // fills the cache
    await callConfirmed(a.token, "update_company_settings", { po_approval_threshold: 50000 });
    expect(await env.KV.get(tenantKey(a, "settings"))).toBeNull();
    const fresh = await callTool(a.token, "get_company_settings");
    expect(fresh.result.structuredContent.po_approval_threshold).toBe(50000);
  });
});

describe("row-level security still holds when a query forgets its WHERE", () => {
  // The query below has NO org_id filter at all: the planted bug.
  const unfiltered = "SELECT org_id, name FROM suppliers";

  it("A sees only A's suppliers and B only B's", async () => {
    for (const me of [a, b]) {
      const rows = await forTenant(env.HYPERDRIVE.connectionString, me.orgId, async (c) => (await c.query<{ org_id: string }>(unfiltered)).rows, { readOnly: true });
      expect(rows).toHaveLength(4);
      expect(new Set(rows.map((r) => r.org_id))).toEqual(new Set([me.orgId]));
    }
  });

  it("the stock_levels view runs as the caller, so it is filtered too", async () => {
    const rows = await forTenant(env.HYPERDRIVE.connectionString, a.orgId, async (c) => (await c.query<{ org_id: string }>("SELECT org_id FROM stock_levels")).rows, { readOnly: true });
    expect(new Set(rows.map((r) => r.org_id))).toEqual(new Set([a.orgId]));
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
    expect(text(await callTool(member.token, "list_stock", { page_size: 5 }))).toContain("product(s) match");
  });

  it("staff (a member) can read but not approve, change rules or settings, invite or remove (403)", async () => {
    for (const [tool, args] of [
      ["update_company_settings", { currency: "GBP" }],
      ["invite_member", { email: uniqueEmail("nope") }],
      ["remove_member", { email: a.email }],
      ["list_company_members", {}],
      ["approve_purchase_order", { po_no: "PO-1003" }],
      ["set_reorder_rule", { sku: "CRK-BAT-01", reorder_point: 1, reorder_qty: 1 }],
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
    const { response, text: body } = await rpcRaw(member.token, "tools/call", { name: "list_stock", arguments: {} });
    expect(response.status).toBe(403);
    expect(body).toContain("no longer a member");
    // They still have their own personal company.
    const own = await connect({ email: memberEmail, name: "Tenant A Member", signIn: true });
    expect(own.orgId).not.toBe(a.orgId);
    expect((await rpcRaw(own.token, "tools/list")).response.status).toBe(200);
  });
});
