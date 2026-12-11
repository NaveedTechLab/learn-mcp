import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantObjectName } from "../../src/tenant";
import { WRITE_LIMIT } from "../../src/user-state";
import { callTool, connect, type Connection, db, rpc, seedCompany, sql, uniqueEmail } from "../helpers";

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
    await inA.addToDraft({ supplier: "A's supplier", items: [{ sku: "A-PRODUCT", quantity: 7 }] });
    expect(await inB.getDraft()).toBeNull();
    // Spending A's whole write limit leaves B's untouched.
    for (let i = 0; i < WRITE_LIMIT; i++) expect((await inA.checkWrite()).allowed).toBe(true);
    expect((await inA.checkWrite()).allowed).toBe(false);
    expect((await inB.checkWrite()).allowed).toBe(true);
  });
});

describe("one person in two companies, through the tools", () => {
  // The person owns company A (the sports distributor) and is also a member
  // of company B (the grocery retailer). Same user id, two connections, each
  // bound to one company by its token.
  let inA: Connection;
  let inB: Connection;
  beforeAll(async () => {
    const email = uniqueEmail("two-companies");
    inA = await connect({ email, name: "Two Hats" });
    expect(await seedCompany(inA.orgId, "distributor")).toBe(12);
    const owner = await connect({ email: uniqueEmail("other-owner"), name: "Other Owner" });
    expect(await seedCompany(owner.orgId, "retailer")).toBe(12);
    await db()
      .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), owner.orgId, inA.userId, new Date().toISOString())
      .run();
    inB = await connect({ email, name: "Two Hats", signIn: true, chooseOrg: owner.orgId });
    expect(inB.userId).toBe(inA.userId);
    expect(inB.orgId).not.toBe(inA.orgId);
  });

  it("keeps a separate draft per company, checked against that company's own catalog", async () => {
    const a = await callTool(inA.token, "add_to_po_draft", { supplier: "Sialkot Sports Works", items: [{ sku: "CRK-BAT-01", quantity: 2 }] });
    expect(a.result.isError, text(a)).toBeFalsy();

    // In B the person sees no draft, and A's supplier and SKU do not exist there.
    expect((await callTool(inB.token, "view_po_draft")).result.structuredContent.has_draft).toBe(false);
    const leak = await callTool(inB.token, "add_to_po_draft", { supplier: "Sialkot Sports Works", items: [{ sku: "CRK-BAT-01", quantity: 1 }] });
    expect(leak.result.isError).toBe(true);
    const leakSku = await callTool(inB.token, "add_to_po_draft", { items: [{ sku: "CRK-BAT-01", quantity: 1 }] });
    expect(leakSku.result.isError).toBe(true);
    expect(text(leakSku)).not.toContain("Cricket");

    const b = await callTool(inB.token, "add_to_po_draft", { supplier: "Punjab Rice Traders", items: [{ sku: "RICE-BAS-5", quantity: 4 }] });
    expect(b.result.isError, text(b)).toBeFalsy();
    const viewA = (await callTool(inA.token, "view_po_draft")).result.structuredContent;
    expect(viewA).toMatchObject({ supplier: "Sialkot Sports Works", items: [{ sku: "CRK-BAT-01", quantity: 2 }] });
  });

  it("submitting B's draft writes only B's rows, and A's draft stays", async () => {
    const draftId = (await callTool(inB.token, "view_po_draft")).result.structuredContent.draft_id as string;
    const submitted = await callTool(inB.token, "submit_po_draft");
    expect(submitted.result.isError, text(submitted)).toBeFalsy();
    const owners = await sql(async (c) => (await c.query<{ org_id: string }>("SELECT org_id FROM purchase_orders WHERE draft_id = $1", [draftId])).rows.map((r) => r.org_id));
    expect(owners).toEqual([inB.orgId]);
    expect((await callTool(inA.token, "view_po_draft")).result.structuredContent.has_draft).toBe(true);
  });

  it("no draft tool takes a user, a company or an object name as input", async () => {
    const tools = (await rpc(inA.token, "tools/list", {})).result.tools as Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>;
    const drafts = tools.filter((t) => ["add_to_po_draft", "view_po_draft", "clear_po_draft", "submit_po_draft"].includes(t.name));
    expect(drafts).toHaveLength(4);
    for (const t of drafts) {
      const props = Object.keys(t.inputSchema.properties ?? {});
      expect(props.filter((p) => /user|org|company|tenant|name|object|draft_id/i.test(p)), t.name).toEqual([]);
    }
  });
});
