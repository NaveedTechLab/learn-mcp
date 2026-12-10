import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantObjectName } from "../../src/tenant";
import { WRITE_LIMIT } from "../../src/user-state";
import { callTool, connect, type Connection, db, makeDedicated, rpc, seedCompany, sql, sqlDedicated, uniqueEmail } from "../helpers";

// Cross-tenant suite for the UserState Durable Object (step 11). The rule:
// every object is named org:<orgId>:user:<userId> from the VERIFIED token,
// never from tool input, so the same person in two companies has two
// separate objects, with separate drafts and separate rate limits.

const objectFor = (orgId: string, userId: string) => env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName({ orgId, userId })));
const text = (reply: { result: { content: Array<{ text: string }> } }) => reply.result.content.map((c) => c.text).join("\n");

describe("object names", () => {
  it("carry the company first, so the same user id in two companies gets two names", () => {
    expect(tenantObjectName({ orgId: "orgA", userId: "u1" })).toBe("org:orgA:user:u1");
    expect(tenantObjectName({ orgId: "orgA", userId: "u1" })).not.toBe(tenantObjectName({ orgId: "orgB", userId: "u1" }));
    // A crafted id can't make one company's name look like another's.
    expect(() => tenantObjectName({ orgId: "orgA:user:u1", userId: "x" })).toThrow();
    expect(() => tenantObjectName({ orgId: "orgA", userId: "u1:evil" })).toThrow();
  });

  it("two users with the same user id in different companies never share an object", async () => {
    const inA = objectFor(`iso-a-${crypto.randomUUID().slice(0, 8)}`, "same-user");
    const inB = objectFor(`iso-b-${crypto.randomUUID().slice(0, 8)}`, "same-user");
    await inA.addToDraft({ customer: "A's customer", items: [{ product: "A's product", quantity: 7 }] });
    expect(await inB.getDraft()).toBeNull();
    // Spending A's whole write limit leaves B's untouched.
    for (let i = 0; i < WRITE_LIMIT; i++) expect((await inA.checkWrite()).allowed).toBe(true);
    expect((await inA.checkWrite()).allowed).toBe(false);
    expect((await inB.checkWrite()).allowed).toBe(true);
  });
});

describe("one person in two companies, through the tools", () => {
  // The person owns company A (shared tier, demo sales) and is also a member
  // of company B (dedicated tier, its own catalog). Same user id, two
  // connections, each bound to one company by its token.
  let inA: Connection;
  let inB: Connection;
  beforeAll(async () => {
    const email = uniqueEmail("two-companies");
    inA = await connect({ email, name: "Two Hats" });
    expect(await seedCompany(inA.orgId)).toBe(125);
    const owner = await connect({ email: uniqueEmail("enterprise-owner"), name: "Enterprise Owner" });
    await makeDedicated(owner.orgId);
    await sqlDedicated(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [owner.orgId]);
      await c.query("INSERT INTO categories (org_id, category_id, code, name) VALUES ($1, 1, 'ENT', 'Enterprise Gear')", [owner.orgId]);
      await c.query("INSERT INTO products (org_id, product_id, name, category_id, list_price) VALUES ($1, 1, 'Enterprise Widget', 1, 5000)", [owner.orgId]);
      await c.query("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, 'Enterprise Only Retail', 'buyer@enterprise.example', 'Islamabad')", [owner.orgId]);
      await c.query("COMMIT");
    });
    await db()
      .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), owner.orgId, inA.userId, new Date().toISOString())
      .run();
    inB = await connect({ email, name: "Two Hats", signIn: true, chooseOrg: owner.orgId });
    expect(inB.userId).toBe(inA.userId);
    expect(inB.orgId).not.toBe(inA.orgId);
  });

  it("keeps a separate draft per company, checked against that company's own catalog", async () => {
    const a = await callTool(inA.token, "add_to_draft", { customer: "Karachi Sports Mart", items: [{ product: "Cricket Bat (English Willow)", quantity: 2 }] });
    expect(a.result.isError, text(a)).toBeFalsy();

    // In B the person sees no draft, and A's customer does not exist there.
    expect((await callTool(inB.token, "view_draft")).result.structuredContent.has_draft).toBe(false);
    const leak = await callTool(inB.token, "add_to_draft", { customer: "Karachi Sports Mart", items: [{ product: "Cricket Bat (English Willow)", quantity: 1 }] });
    expect(leak.result.isError).toBe(true);
    expect(text(leak)).not.toContain("Enterprise Widget, Cricket");

    const b = await callTool(inB.token, "add_to_draft", { customer: "Enterprise Only Retail", items: [{ product: "Enterprise Widget", quantity: 4 }] });
    expect(b.result.isError, text(b)).toBeFalsy();
    const viewA = (await callTool(inA.token, "view_draft")).result.structuredContent;
    expect(viewA).toMatchObject({ customer: "Karachi Sports Mart", items: [{ product: "Cricket Bat (English Willow)", quantity: 2 }] });
  });

  it("submitting B's draft writes only to B's dedicated database, and A's draft stays", async () => {
    const submitted = await callTool(inB.token, "submit_draft");
    expect(submitted.result.isError, text(submitted)).toBeFalsy();
    const draftId = submitted.result.structuredContent.draft_id as string;
    const inShared = await sql(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE draft_id = $1", [draftId])).rows[0].n);
    const inDedicated = await sqlDedicated(async (c) => (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND draft_id = $2", [inB.orgId, draftId])).rows[0].n);
    expect({ inShared, inDedicated }).toEqual({ inShared: 0, inDedicated: 1 });
    expect((await callTool(inA.token, "view_draft")).result.structuredContent.has_draft).toBe(true);
  });

  it("no draft tool takes a user, a company or an object name as input", async () => {
    const tools = (await rpc(inA.token, "tools/list", {})).result.tools as Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>;
    const drafts = tools.filter((t) => ["add_to_draft", "view_draft", "clear_draft", "submit_draft"].includes(t.name));
    expect(drafts).toHaveLength(4);
    for (const t of drafts) {
      const props = Object.keys(t.inputSchema.properties ?? {});
      expect(props.filter((p) => /user|org|company|tenant|name|object|draft_id/i.test(p)), t.name).toEqual([]);
    }
  });
});
