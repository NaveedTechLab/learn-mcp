import { beforeAll, describe, expect, it } from "vitest";
import { BASE, callTool, connect, db, rpc, rpcRaw, uniqueEmail } from "./helpers";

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

describe("companies, roles and per-user notes", () => {
  // Ayesha signs up: she gets her own company and is its admin.
  // Bilal signs up separately: his own company.
  // Bilal is then added to Ayesha's company as a member and connects for it.
  let ayesha: Awaited<ReturnType<typeof connect>>;
  let bilalOwn: Awaited<ReturnType<typeof connect>>;
  let bilalInAyeshas: Awaited<ReturnType<typeof connect>>;
  let ayeshaNoteId = "";
  const bilalEmail = uniqueEmail("bilal");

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

    const created = await callTool(ayesha.token, "create_note", { customer: "Sialkot Sports", text: "Ayesha's private note.", type: "call" });
    ayeshaNoteId = created.result.structuredContent.note.id;
  });

  it("another company's user can't list, read or delete the note", async () => {
    const listed = await callTool(bilalOwn.token, "list_notes", {});
    expect(listed.result.structuredContent.notes.map((n: { id: string }) => n.id)).not.toContain(ayeshaNoteId);

    const read = await callTool(bilalOwn.token, "get_note", { id: ayeshaNoteId });
    expect(read.result.isError).toBe(true);
    const removed = await callTool(bilalOwn.token, "delete_note", { id: ayeshaNoteId });
    expect(removed.result.isError).toBe(true);

    const uri = `note://${ayeshaNoteId}`;
    const resource = await rpc(bilalOwn.token, "resources/read", { uri }, uri);
    expect(resource.error?.code).toBe(-32602);
  });

  it("a colleague in the SAME company still can't see the note (keys are per user)", async () => {
    const listed = await callTool(bilalInAyeshas.token, "list_notes", {});
    expect(listed.result.structuredContent.notes.map((n: { id: string }) => n.id)).not.toContain(ayeshaNoteId);
    const read = await callTool(bilalInAyeshas.token, "get_note", { id: ayeshaNoteId });
    expect(read.result.isError).toBe(true);

    // And the owner still has it.
    const own = await callTool(ayesha.token, "get_note", { id: ayeshaNoteId });
    expect(own.result.structuredContent.note.text).toBe("Ayesha's private note.");
  });

  it("stores the note under org:<orgId>:user:<userId>:note:<id>", async () => {
    const { env } = await import("cloudflare:workers");
    const key = `org:${ayesha.orgId}:user:${ayesha.userId}:note:${ayeshaNoteId}`;
    expect(await env.NOTES.get(key)).not.toBeNull();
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
