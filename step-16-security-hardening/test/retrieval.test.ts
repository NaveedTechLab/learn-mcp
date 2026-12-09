import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { checkVectors, EMBEDDING_DIMENSIONS, EmbeddingError, testEmbedder, toVectorLiteral } from "../src/embeddings";
import { PolicyDocumentError, splitDocument } from "../src/policies";
import { compareWithBaseline, type QuestionResult, scoreRun } from "../scripts/retrieval-score";
import { asConnectorWithoutTenant, callTool, connect, type Connection, db, loadPolicies, makeDedicated, seedCompany, sql, sqlDedicated, uniqueEmail, callConfirmed } from "./helpers";

// ---------------------------------------------------------------------------
// Search by meaning (step 08). Two companies, like the deployed server:
//   A  shared tier,    policy set "standard" (discounts up to 15%, new customers 5%)
//   B  dedicated tier, policy set "strict"   (discounts up to 10%, new customers none)
// Everything runs through the real tools, pgvector and row-level security on
// the test Postgres, with the deterministic test embedder (EMBEDDER=test).
// ---------------------------------------------------------------------------

type Reply = { result: { isError?: boolean; content: Array<{ text: string }>; structuredContent: Record<string, unknown> } };
type Hit = { document: string; line: number; text: string; similarity: number };

let a: Connection;
let b: Connection;
let member: Connection;
const tokenOf: Record<string, () => string> = { a: () => a.token, b: () => b.token };

const text = (reply: Reply) => reply.result.content.map((c) => c.text).join("\n");
const search = async (token: string, question: string) => (await callTool(token, "search_sales_policy", { question })) as Reply;
const hits = (reply: Reply) => reply.result.structuredContent.passages as Hit[];

// Phrases that exist ONLY in B's (strict) policies.
const B_ONLY = ["regional manager", "credit note", "restocking fee", "contract price", "interest of 3%"];

beforeAll(async () => {
  a = await connect({ email: uniqueEmail("policy-a"), name: "Policy A" });
  b = await connect({ email: uniqueEmail("policy-b"), name: "Policy B" });
  expect(await seedCompany(a.orgId)).toBe(125);
  expect(await loadPolicies(a.orgId, "standard")).toBe(16);

  await makeDedicated(b.orgId);
  expect(await seedCompany(b.orgId, "dedicated")).toBe(125);
  expect(await loadPolicies(b.orgId, "strict", "dedicated")).toBe(14);

  // A member (not admin) of company A, for the admin-only tool.
  const memberEmail = uniqueEmail("policy-member");
  const own = await connect({ email: memberEmail, name: "Policy Member" });
  await db()
    .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
    .bind(crypto.randomUUID(), a.orgId, own.userId, new Date().toISOString())
    .run();
  member = await connect({ email: memberEmail, name: "Policy Member", signIn: true, chooseOrg: a.orgId });
});

describe("passages and embeddings", () => {
  it("splits a document into one passage per numbered rule, with its true line number", () => {
    const doc = splitDocument("returns.md", "# Returns\n\nSome intro text.\n1. First rule.\n\n2. Second rule.\n");
    expect(doc.title).toBe("Returns");
    expect(doc.passages).toEqual([
      { line: 4, content: "First rule." },
      { line: 6, content: "Second rule." },
    ]);
  });

  it("takes the title from the document's name when the first line is already a rule", () => {
    const doc = splitDocument("delivery-terms.md", "1. Orders inside Lahore are delivered free.");
    expect(doc.title).toBe("Delivery terms");
    expect(doc.passages).toEqual([{ line: 1, content: "Orders inside Lahore are delivered free." }]);
  });

  it("refuses a document with no rules, a bad name, or too much text", () => {
    expect(() => splitDocument("returns.md", "# Returns\nJust prose.")).toThrow(PolicyDocumentError);
    expect(() => splitDocument("../secrets.md", "1. x")).toThrow(PolicyDocumentError);
    expect(() => splitDocument("big.md", `1. ${"x".repeat(25_000)}`)).toThrow(/limit is 20000/);
  });

  it("the test embedder is deterministic and always returns 1,024 numbers", async () => {
    const [v1, v2, empty] = await testEmbedder.embed(["refund within 7 days", "refund within 7 days", "the of and"]);
    expect(v1).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(v1).toEqual(v2);
    expect(empty.some((x) => x !== 0)).toBe(true);
  });

  it("fails loudly on a vector of the wrong length", () => {
    expect(() => checkVectors([new Array(768).fill(0.1)], 1, "some-model")).toThrow(EmbeddingError);
    expect(() => checkVectors([], 1, "some-model")).toThrow(/0 vector/);
  });

  it("the vector(1024) column refuses a 768-number vector (practice question 8)", async () => {
    await expect(
      sql(async (client) => {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [a.orgId]);
        try {
          await client.query("INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'returns.md', 99, 'x', $2::vector, 'test')", [
            a.orgId,
            toVectorLiteral(new Array(768).fill(0.1)),
          ]);
        } finally {
          await client.query("ROLLBACK");
        }
      }),
    ).rejects.toThrow(/expected 1024 dimensions/);
  });
});

describe("search_sales_policy: cite or abstain", () => {
  it("cites document and line, and each company gets its OWN rule for the same question", async () => {
    const question = "Can I give a 15% discount to a new customer?";
    const aReply = await search(a.token, question);
    const bReply = await search(b.token, question);
    expect(aReply.result.isError).toBeFalsy();
    expect(hits(aReply).map((h) => `${h.document}:${h.line}`)).toContain("discounts.md:6");
    expect(hits(bReply).map((h) => `${h.document}:${h.line}`)).toContain("discounts.md:5");
    // The text a client shows the model carries the citation too.
    expect(text(aReply)).toContain("[discounts.md line 6]");
    expect(text(aReply)).toContain("at most 5% off");
    expect(text(bReply)).toContain("no discount until their first invoice");
  });

  it("abstains, with no passages, when the policies don't cover the question", async () => {
    const reply = await search(a.token, "How many paid holidays do our warehouse staff get each year?");
    expect(reply.result.structuredContent.abstained).toBe(true);
    expect(hits(reply)).toEqual([]);
    expect(text(reply)).toMatch(/^ABSTAINED: the company's sales policies don't cover this/);
  });

  it("the question set, through the real tool and pgvector, is at or above its baseline", async () => {
    const set = env.TEST_RETRIEVAL_EVAL;
    const results: QuestionResult[] = [];
    for (const q of set.questions) {
      const reply = await search(tokenOf[q.company](), q.question);
      results.push({ id: q.id, abstained: reply.result.structuredContent.abstained as boolean, passages: hits(reply) });
    }
    const score = scoreRun(set.questions, results);
    const baseline = env.TEST_RETRIEVAL_BASELINE[testEmbedder.model];
    expect(compareWithBaseline(score, baseline), JSON.stringify(score.misses)).toEqual([]);
  });

  it("refuses an empty or huge question before any search", async () => {
    for (const question of ["", "x".repeat(501)]) {
      const reply = (await callTool(a.token, "search_sales_policy", { question })) as Reply;
      expect(reply.result.isError).toBe(true);
    }
  });
});

describe("tenant isolation for passages and embeddings", () => {
  it("one company's search never returns another company's passage, even in that company's exact words", async () => {
    // Each question is B's own rule, word for word: the closest passage in
    // the WHOLE system is B's. A must still see only A's passages (or abstain).
    for (const phrase of [
      "Only a regional manager may approve any discount",
      "Refunds are given as a credit note against the next order",
      "Overdue amounts carry interest of 3% per month",
    ]) {
      const reply = await search(a.token, phrase);
      const all = `${text(reply)}\n${JSON.stringify(reply.result.structuredContent)}`;
      for (const marker of B_ONLY) expect(all, phrase).not.toContain(marker);
    }
  });

  it("and the other way round: B (dedicated) never sees A's passages", async () => {
    const reply = await search(b.token, "A salesperson may give up to 10% off the list price on any order without asking anyone");
    const all = JSON.stringify(reply.result.structuredContent);
    expect(all).not.toContain("store manager");
    expect(all).not.toContain("up to 10% off the list price on any order without asking");
  });

  it("row-level security is forced: the connector with no company set sees no passages and no documents", async () => {
    const counts = await asConnectorWithoutTenant(async (c) => ({
      passages: Number((await c.query("SELECT count(*) AS n FROM policy_passages")).rows[0].n),
      documents: Number((await c.query("SELECT count(*) AS n FROM policy_documents")).rows[0].n),
    }));
    expect(counts).toEqual({ passages: 0, documents: 0 });
    // The superuser (which bypasses RLS) sees A's passages, so they do exist.
    const all = await sql(async (c) => Number((await c.query("SELECT count(*) AS n FROM policy_passages WHERE org_id = $1", [a.orgId])).rows[0].n));
    expect(all).toBe(16);
  });

  it("row-level security refuses a passage written for another company (WITH CHECK)", async () => {
    await expect(
      asConnectorWithoutTenant(async (c) => {
        await c.query("BEGIN");
        await c.query("SELECT set_config('app.tenant_id', $1, true)", [a.orgId]);
        try {
          await c.query("INSERT INTO policy_documents (org_id, document_id, title, line_count, updated_by) VALUES ($1, 'evil.md', 'Evil', 1, 'x')", [b.orgId]);
        } finally {
          await c.query("ROLLBACK");
        }
      }),
    ).rejects.toThrow(/row-level security/);
  });

  it("B's passages live only in the dedicated database, A's only in the shared one", async () => {
    const shared = await sql(async (c) => Number((await c.query("SELECT count(*) AS n FROM policy_passages WHERE org_id = $1", [b.orgId])).rows[0].n));
    const dedicated = await sqlDedicated(async (c) => Number((await c.query("SELECT count(*) AS n FROM policy_passages WHERE org_id = $1", [a.orgId])).rows[0].n));
    expect({ shared, dedicated }).toEqual({ shared: 0, dedicated: 0 });
  });
});

describe("find_products", () => {
  it("finds a product by its description, in the user's words", async () => {
    const reply = (await callTool(a.token, "find_products", { description: "protect a footballer's lower legs from kicks", limit: 3 })) as Reply;
    const products = reply.result.structuredContent.products as Array<{ name: string; matched_by: string }>;
    expect(products[0]).toMatchObject({ name: "Shin Guards", matched_by: "meaning" });
  });

  it("finds a product by its exact code (search by words beside search by meaning)", async () => {
    const reply = (await callTool(a.token, "find_products", { description: "Do we still stock FTB-2003?" })) as Reply;
    const products = reply.result.structuredContent.products as Array<{ name: string; sku: string; matched_by: string }>;
    expect(products[0]).toMatchObject({ name: "Shin Guards", sku: "FTB-2003", matched_by: "code" });
  });

  it("says the catalog has nothing like it, instead of the closest wrong product", async () => {
    const reply = (await callTool(a.token, "find_products", { description: "vaccine refrigerator cold storage" })) as Reply;
    expect(reply.result.structuredContent.abstained).toBe(true);
  });
});

describe("add_policy_document (admin only)", () => {
  const doc = "# Delivery policy\n\n1. Orders inside Lahore are delivered free within 2 working days.\n2. Orders to other cities pay a flat PKR 500 courier fee.\n";

  it("refuses a member with a clear 403-style error, and stores nothing", async () => {
    const reply = (await callConfirmed(member.token, "add_policy_document", { document_id: "delivery.md", text: doc })) as Reply;
    expect(reply.result.isError).toBe(true);
    expect(text(reply)).toContain("403 Forbidden");
    const n = await sql(async (c) => Number((await c.query("SELECT count(*) AS n FROM policy_documents WHERE org_id = $1 AND document_id = 'delivery.md'", [a.orgId])).rows[0].n));
    expect(n).toBe(0);
  });

  it("stores a new document for the admin's company, and search finds and cites it", async () => {
    const reply = (await callConfirmed(a.token, "add_policy_document", { document_id: "delivery.md", text: doc })) as Reply;
    expect(reply.result.isError, text(reply)).toBeFalsy();
    expect(reply.result.structuredContent).toMatchObject({ document: "delivery.md", passages: 2, replaced: false, lines: [3, 4] });
    const found = await search(a.token, "Are orders delivered free in Lahore?");
    expect(hits(found)[0]).toMatchObject({ document: "delivery.md", line: 3 });
    // ... and only for that company.
    const other = await search(b.token, "Are orders delivered free in Lahore?");
    expect(JSON.stringify(other.result.structuredContent)).not.toContain("delivery.md");
  });

  it("replaces the previous version in one go: old rules disappear", async () => {
    const v2 = "# Delivery policy\n\n1. All orders pay a flat PKR 300 courier fee, everywhere.\n";
    const reply = (await callConfirmed(a.token, "add_policy_document", { document_id: "delivery.md", text: v2 })) as Reply;
    expect(reply.result.structuredContent).toMatchObject({ passages: 1, replaced: true });
    const rows = await sql(async (c) => (await c.query("SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'delivery.md'", [a.orgId])).rows);
    expect(rows).toEqual([{ line: 3, content: "All orders pay a flat PKR 300 courier fee, everywhere." }]);
  });

  it("returns a clear error for a document with no numbered rules or one that is too large", async () => {
    const none = (await callConfirmed(a.token, "add_policy_document", { document_id: "notes.md", text: "# Notes\nNo rules here." })) as Reply;
    expect(none.result.isError).toBe(true);
    expect(text(none)).toContain("no numbered rules");
    const big = (await callConfirmed(a.token, "add_policy_document", { document_id: "big.md", text: `1. ${"x".repeat(20_001)}` })) as Reply;
    expect(big.result.isError).toBe(true);
  });
});
