import { beforeAll, describe, expect, it } from "vitest";
import { BASE, callTool, connect, db, rpc, rpcRaw, seedCompany, sql, uniqueEmail } from "./helpers";

describe("sign-in is required", () => {
  it("answers /mcp without a token with 401 and where to sign in", async () => {
    const { response } = await rpcRaw(null, "tools/list");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("refuses a token it did not issue", async () => {
    const fake = ["eyJhbGciOiJFZERTQSJ9", btoa(JSON.stringify({ sub: "x", aud: `${BASE}/mcp` })), "c2lnbmF0dXJl"].join(".");
    const { response } = await rpcRaw(fake, "tools/list");
    expect(response.status).toBe(401);
  });

  it("publishes the discovery documents clients look for", async () => {
    const { exports } = await import("cloudflare:workers");
    const prm = (await (await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>;
    expect(prm.resource).toBe(`${BASE}/mcp`);
    expect(prm.authorization_servers).toEqual([`${BASE}/api/auth`]);

    const as = (await (await exports.default.fetch(`${BASE}/.well-known/oauth-authorization-server/api/auth`)).json()) as Record<string, unknown>;
    expect(as.issuer).toBe(`${BASE}/api/auth`);
    // CIMD is preferred; DCR is kept as the fallback.
    expect(as.client_id_metadata_document_supported).toBe(true);
    expect(as.registration_endpoint).toBe(`${BASE}/api/auth/oauth2/register`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
  });
});

describe("companies, roles and company-scoped sales data", () => {
  // Ayesha signs up: she gets her own company and is its admin.
  // Bilal signs up separately: his own company.
  // Bilal is then added to Ayesha's company as a member and connects for it.
  let ayesha: Awaited<ReturnType<typeof connect>>;
  let bilalOwn: Awaited<ReturnType<typeof connect>>;
  let bilalInAyeshas: Awaited<ReturnType<typeof connect>>;
  const bilalEmail = uniqueEmail("bilal");

  const customersOf = async (token: string) => {
    const reply = await callTool(token, "answer_business_question", { question: "best_customers", limit: 25 });
    expect(reply.result.isError, reply.result.content?.[0]?.text).toBeFalsy();
    return (reply.result.structuredContent.rows as Array<{ customer: string }>).map((r) => r.customer);
  };

  beforeAll(async () => {
    ayesha = await connect({ email: uniqueEmail("ayesha"), name: "Ayesha" });
    bilalOwn = await connect({ email: bilalEmail, name: "Bilal" });
    expect(ayesha.orgId).toBeTruthy();
    expect(bilalOwn.orgId).not.toBe(ayesha.orgId);

    await db()
      .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), ayesha.orgId, bilalOwn.userId, new Date().toISOString())
      .run();
    // Bilal now has two companies, so sign-in asks which one: he picks Ayesha's.
    bilalInAyeshas = await connect({ email: bilalEmail, name: "Bilal", signIn: true, chooseOrg: ayesha.orgId });
    expect(bilalInAyeshas.orgId).toBe(ayesha.orgId);

    // Ayesha's company gets the demo sales. Bilal's own company gets one
    // private customer and order of its own, and nothing else.
    expect(await seedCompany(ayesha.orgId)).toBe(125);
    await sql(async (client) => {
      await client.query("INSERT INTO categories (org_id, category_id, code, name) VALUES ($1, 1, 'SEC', 'Secret')", [bilalOwn.orgId]);
      await client.query("INSERT INTO products (org_id, product_id, name, category_id, list_price) VALUES ($1, 1, 'Secret Product', 1, 99)", [bilalOwn.orgId]);
      await client.query("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, 'Bilal Secret Customer', 'secret@bilal.example', 'Murree')", [bilalOwn.orgId]);
      await client.query("INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 1, 'SO-9001', 1, '2026-11-15')", [bilalOwn.orgId]);
      await client.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 1, 3, 99)", [bilalOwn.orgId]);
    });
  });

  it("each company sees only its own customers, never another company's or the demo company's", async () => {
    const ayeshas = await customersOf(ayesha.token);
    expect(ayeshas).toContain("Karachi Sports Mart");
    expect(ayeshas).not.toContain("Bilal Secret Customer");

    const bilals = await customersOf(bilalOwn.token);
    expect(bilals).toEqual(["Bilal Secret Customer"]);

    // The spreadsheet comparison is scoped too: Bilal's company has no spreadsheet.
    const compared = await callTool(bilalOwn.token, "compare_designs", { comparison: "customer_cities" });
    expect(compared.result.structuredContent.flat).toEqual([]);
  });

  it("a colleague connected for the SAME company sees the same company data", async () => {
    expect(await customersOf(bilalInAyeshas.token)).toEqual(await customersOf(ayesha.token));
  });

  it("the same ids in two companies never collide: the company is part of every key", async () => {
    // Both companies have a customer_id 1, as separate rows.
    const count = await sql(async (client) => (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM customers WHERE customer_id = 1 AND org_id = ANY ($1)", [[ayesha.orgId, bilalOwn.orgId]])).rows[0].n);
    expect(count).toBe(2);
    // And a row can't point at another company's row: the foreign key includes org_id.
    await expect(
      sql((client) => client.query("INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 2, 'SO-9002', 2, '2026-11-16')", [bilalOwn.orgId])),
    ).rejects.toThrow(/foreign key/);
  });

  it("lets an admin list the company's members", async () => {
    const reply = await callTool(ayesha.token, "list_company_members");
    expect(reply.result.isError).toBeFalsy();
    const members = reply.result.structuredContent.members as Array<{ name: string; role: string }>;
    expect(members.map((m) => `${m.name}:${m.role}`).sort()).toEqual(["Ayesha:admin", "Bilal:member"]);
  });

  it("refuses list_company_members to a member with a clear 403-style error", async () => {
    const reply = await callTool(bilalInAyeshas.token, "list_company_members");
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("403 Forbidden");
  });

  it("checks the role on every request: a demotion takes effect on the next call", async () => {
    await db().prepare(`UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?`).bind(ayesha.userId, ayesha.orgId).run();
    try {
      const reply = await callTool(ayesha.token, "list_company_members");
      expect(reply.result.isError).toBe(true);
    } finally {
      await db().prepare(`UPDATE member SET role = 'admin' WHERE userId = ? AND organizationId = ?`).bind(ayesha.userId, ayesha.orgId).run();
    }
  });

  it("a removed member's token stops working on the next call (403)", async () => {
    await db().prepare(`DELETE FROM member WHERE userId = ? AND organizationId = ?`).bind(bilalInAyeshas.userId, ayesha.orgId).run();
    const { response, text } = await rpcRaw(bilalInAyeshas.token, "tools/list");
    expect(response.status).toBe(403);
    expect(text).toContain("no longer a member");
    // His own company still works.
    const own = await rpcRaw(bilalOwn.token, "tools/list");
    expect(own.response.status).toBe(200);
  });

  it("never takes a company or user id as tool input", async () => {
    const reply = await rpc(ayesha.token, "tools/list");
    for (const tool of reply.result.tools as Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>) {
      const props = Object.keys(tool.inputSchema.properties ?? {}).map((p) => p.toLowerCase());
      expect(props.filter((p) => p.includes("org") || p.includes("user") || p.includes("company")), tool.name).toEqual([]);
    }
  });
});
