import { beforeAll, describe, expect, it } from "vitest";
import { callTool, connect, type Connection, makeDedicated, rpc, rpcRaw, sql, sqlDedicated, uniqueEmail, callConfirmed } from "../helpers";

// ---------------------------------------------------------------------------
// Cross-tenant suite for skills (step 10). Two companies, each an admin with
// its own playbook:
//   A  shared tier:    its playbook row in the SHARED database
//   B  dedicated tier: its playbook row in its own DEDICATED database
// Each company must see only its own playbook through skills/list, skills/get
// and resources/read, and every per-company answer must be cached privately.
// ---------------------------------------------------------------------------

const PLAYBOOK = "skill://stockroom/company-playbook/SKILL.md";
const REVIEW = "skill://stockroom/monthly-sales-review/SKILL.md";

const A_MARKER = "ALPHA-TARGET-7731";
const B_MARKER = "BRAVO-TARGET-4402";

const playbookFor = (marker: string) => ({
  sales_targets: `Monthly target ${marker}.`,
  product_terms: `Terms for ${marker} only.`,
  sign_off_steps: [`Manager of ${marker} signs`],
});

let a: Connection;
let b: Connection;

beforeAll(async () => {
  a = await connect({ email: uniqueEmail("skills-a"), name: "Skills Tenant A" });
  b = await connect({ email: uniqueEmail("skills-b"), name: "Skills Tenant B" });
  await makeDedicated(b.orgId);
  for (const [who, marker] of [[a, A_MARKER], [b, B_MARKER]] as const) {
    const saved = await callConfirmed(who.token, "update_company_playbook", playbookFor(marker));
    expect(saved.result.isError, JSON.stringify(saved.result)).toBeFalsy();
  }
});

/** Everything a client can see about skills, as one string. */
async function everythingVisibleTo(token: string): Promise<string> {
  const list = await rpc(token, "skills/list");
  const parts = [JSON.stringify(list)];
  for (const skill of list.result.skills as Array<{ uri: string; resources: Array<{ uri: string }> }>) {
    parts.push(JSON.stringify(await rpc(token, "skills/get", { uri: skill.uri })));
    for (const file of skill.resources) parts.push(JSON.stringify(await rpc(token, "resources/read", { uri: file.uri }, file.uri)));
  }
  parts.push(JSON.stringify(await callTool(token, "get_company_playbook")));
  return parts.join("\n");
}

describe("each company sees only its own playbook", () => {
  it("A sees A's playbook and never B's (skills/list, skills/get, resources/read, the tool)", async () => {
    const seen = await everythingVisibleTo(a.token);
    expect(seen).toContain(A_MARKER);
    expect(seen).not.toContain(B_MARKER);
    expect(seen).not.toContain(b.orgId);
  });

  it("B (dedicated database) sees B's playbook and never A's", async () => {
    const seen = await everythingVisibleTo(b.token);
    expect(seen).toContain(B_MARKER);
    expect(seen).not.toContain(A_MARKER);
    expect(seen).not.toContain(a.orgId);
  });

  it("the same playbook URI gives each caller a different file, with a different digest", async () => {
    const digestA = (await rpc(a.token, "skills/get", { uri: PLAYBOOK })).result.skill.resources[0].digest;
    const digestB = (await rpc(b.token, "skills/get", { uri: PLAYBOOK })).result.skill.resources[0].digest;
    expect(digestA).not.toBe(digestB);
    // The shared skill is byte-for-byte the same for both.
    const reviewA = (await rpc(a.token, "skills/get", { uri: REVIEW })).result.skill.resources;
    const reviewB = (await rpc(b.token, "skills/get", { uri: REVIEW })).result.skill.resources;
    expect(reviewA).toEqual(reviewB);
  });

  it("no URI trick reaches another company: the company is never part of the address", async () => {
    for (const uri of [
      `skill://stockroom/company-playbook/SKILL.md?org=${b.orgId}`,
      `skill://stockroom/${b.orgId}/company-playbook/SKILL.md`,
      `skill://stockroom/company-playbook/${b.orgId}/SKILL.md`,
      "skill://stockroom/company-playbook/../company-playbook/SKILL.md",
    ]) {
      const read = await rpcRaw(a.token, "resources/read", { uri }, uri);
      expect(read.text, uri).not.toContain(B_MARKER);
      const got = await rpcRaw(a.token, "skills/get", { uri });
      expect(got.text, uri).not.toContain(B_MARKER);
    }
  });

  it("the rows really are apart: A's in the shared database, B's only in the dedicated one", async () => {
    const shared = await sql((c) => c.query<{ org_id: string }>("SELECT org_id FROM company_playbook WHERE org_id IN ($1, $2)", [a.orgId, b.orgId]));
    const dedicated = await sqlDedicated((c) => c.query<{ org_id: string }>("SELECT org_id FROM company_playbook WHERE org_id IN ($1, $2)", [a.orgId, b.orgId]));
    expect(shared.rows.map((r) => r.org_id)).toEqual([a.orgId]);
    expect(dedicated.rows.map((r) => r.org_id)).toEqual([b.orgId]);
  });
});

describe("per-company answers are never cached as public", () => {
  it("skills/list, skills/get and skill files all say cacheScope private", async () => {
    const list = await rpc(a.token, "skills/list");
    expect(list.result.cacheScope).toBe("private");
    for (const uri of [PLAYBOOK, REVIEW]) {
      expect((await rpc(a.token, "skills/get", { uri })).result.cacheScope, uri).toBe("private");
      const read = await rpc(a.token, "resources/read", { uri }, uri);
      expect(read.result.cacheScope, uri).toBe("private");
    }
  });
});
