# Step 08 notes: Search by meaning with pgvector (cite or abstain)

**Live MCP URL:** https://learn-mcp-step-08.qureshinaveedgiaic.workers.dev/mcp

**Project defence video:** https://youtu.be/iftd5Rd6O5Q

## What I built

- Migration 009: `CREATE EXTENSION vector`; `policy_documents` and
  `policy_passages` (`org_id`, `document_id`, `line`, `content`,
  `embedding vector(1024)`, `embedding_model`), the company in every key,
  forced row-level security with `USING` and `WITH CHECK` like step 6. Products
  get a `sku`, a one-sentence `description` and a `description_embedding`.
  The connector may read and replace passages; only the owner writes products.
- Migration 010: HNSW indexes (`vector_cosine_ops`) on passages and products.
- `src/embeddings.ts`: one `Embedder` interface. bge-m3 through the Worker's
  `AI` binding, the same model through Workers AI for the Node scripts, and a
  deterministic test embedder (word hashing) for tests and CI. Every vector is
  checked for 1,024 numbers, and every stored vector records its model; a
  search compares only vectors of the same model.
- `src/policies.ts`: one passage per numbered rule, with its real line number.
- `src/retrieval.ts`: `searchPolicies` (three nearest passages for the
  signed-in company, inside the tenant transaction, threshold, abstain),
  `findProducts` (hybrid: exact code match by words, then meaning),
  `replaceDocument` (one transaction).
- Tools: `search_sales_policy` and `find_products` (read-only, cite or
  abstain), `add_policy_document` (admins only, destructive + idempotent).
- Policies: `policies/standard` (company A: discounts up to 15%, new customers
  5%) and `policies/strict` (company B: up to 10%, new customers none).
  `npm run embed -- <orgId> <set> [--prod]` loads them per company, to the
  company's own database (shared or dedicated).
- `evals/retrieval.json` (12 questions), `evals/products.json` (6),
  `npm run eval:retrieval`, `evals/baseline.json`, and CI in
  `.github/workflows/step-08-retrieval.yml` (typecheck, eval with the test
  embedder, all tests on Postgres + pgvector). No secrets needed.
- The Node scripts reach Workers AI through my existing `wrangler login`
  (`scripts/script-embedder.ts`), so no API token was created or stored.

## Resources

| What | Name |
| --- | --- |
| Worker | `learn-mcp-step-08` |
| D1 (auth only) | `learn-mcp-step-08-auth` |
| KV | `learn-mcp-step-08-kv` |
| Neon branches | `step-08` (deployed), `step-08-dev` (local), auto-delete never |
| Hyperdrive | `learn-mcp-step-08` -> neondb, `learn-mcp-step-08-enterprise` -> stockroom_enterprise, caching off |
| Workers AI | `AI` binding, `@cf/baai/bge-m3` |
| Secret | `BETTER_AUTH_SECRET` only |

Companies on the deployed server: A "Naveed Qureshi's company" (shared tier,
standard policies), B "Muhammed Naveed's company" (dedicated tier, strict
policies). 125 demo orders each.

## Retrieval results

Threshold chosen for bge-m3: **0.48** (similarity = 1 - cosine distance).

| Run | Found in top 3 | Correct abstentions | False abstentions |
| --- | --- | --- | --- |
| bge-m3, threshold 0.48 (`npm run eval:retrieval`) | **10/10** | **2/2** | 0 |
| test embedder, threshold 0.2 (CI, `npm run eval:retrieval:ci`) | 6/10 | 2/2 | 3 |

How I chose 0.48 (`npm run eval:retrieval -- --sweep`): with bge-m3 every
threshold from 0.400 to 0.550 gave 10/10 and 2/2. Below 0.40 the off-topic
questions stopped abstaining (their best passage scored 0.398 and 0.378).
Above 0.55 right answers started to abstain (the weakest needed citation,
b5 credit-terms.md line 7, scored 0.558). 0.48 sits in the middle of that gap.
In the Inspector the off-topic question scored 0.418, so the real margin is
smaller than the eval shows; I'll watch `best_similarity` in the
`policy_search` logs.

The test embedder only measures word overlap (no meaning), so its numbers are
lower. CI uses it as a floor: if a change makes it drop, the build fails.
The same 12 questions also run through the real `search_sales_policy` tool and
pgvector in `test/retrieval.test.ts`.

### Search by words beside search by meaning (products)

`npm run eval:retrieval -- --products <orgId>` on step-08-dev, bge-m3:

| | Meaning questions | Code questions (FTB-2003, CRK-1004, HKY-3003) |
| --- | --- | --- |
| Meaning only | 3/3 | 0/3 (all abstained) |
| Hybrid (exact code, then meaning) | 3/3 | 3/3 |

Embeddings don't understand product codes, so hybrid search stays in `find_products`.

### Index, EXPLAIN and cost

- `EXPLAIN ANALYZE` of a policy search as the connector, one company (17
  passages): Postgres uses the primary key index on `org_id`
  (Bitmap Index Scan on `policy_passages_pkey`), then sorts that company's
  rows by `<=>` exactly. The HNSW index is NOT used, even with
  `enable_seqscan = off`. About 3 ms. At this size an exact scan is right.
- HNSW starts to matter at tens of thousands of passages per search. It is
  approximate, and with row-level security and the company filter applied
  after the index, it may return fewer than three rows for a small company
  in a big shared table. Check with EXPLAIN when the data grows.
- Storage: one `vector(1024)` is about 4 KB, so 1,000 passages is about 4 MB,
  plus roughly the same again for the HNSW index.
- Workers AI: bge-m3 costs $0.012 per million input tokens (1,075 neurons per
  million). The free allowance is 10,000 neurons per day, about 9 million
  tokens. 1,000 passages of about 40 tokens is 40,000 tokens: about 43
  neurons, roughly $0.0005. Each search embeds one short question.

## Test results

- `npm test`: **115/115 passed** (9 files), on Postgres 16 + pgvector in WSL,
  with the test embedder. New `test/retrieval.test.ts`:
  - splitter, dimensions, and a `vector(1024)` column refusing 768 numbers
  - cite: the same question gives A `discounts.md line 6` and B `discounts.md line 5`
  - abstain
  - the question set at or above its baseline, through the real tool
  - tenant isolation: A searching B's rules word for word never gets B's
    passages, and the other way round; with no company set the connector
    sees 0 passages; `WITH CHECK` refuses a row for another company; B's
    passages exist only in the dedicated database
  - `find_products` by meaning, by code, and abstaining
  - `add_policy_document`: 403 for a member, store, replace, too large, no rules
- The step 07 cross-tenant suite still passes (security test updated for the
  two new tables and their grants).
- `npm run eval:retrieval:ci`: PASS.
- Local MCP Inspector: all four checks passed (cite, abstain, product by
  meaning, product by code), plus `add_policy_document`.

## Deployed tests (2026-12-08)

- Claude (`claude.png`), company B, dedicated:
  - Opened box: cited `returns.md` lines 4, 3, 6.
  - 15% for a new customer: "no", citing `discounts.md` lines 5, 4, 3.
  - Paid holidays: abstained and suggested asking a manager or HR.
  - Shins: Shin Guards (FTB-2003) and Wicket Keeping Pads.
- ChatGPT (`chatgpt.png`), company A, shared:
  - Opened box: `returns.md` line 4.
  - 15% for a new customer: "no, at most 5%", citing `discounts.md` lines 6, 4, 5.
  - Paid holidays: abstained.
  - Shins: Shin Guards (FTB-2003).
- The same question gave each company its own rule.

## Findings

- **Bug found in the Inspector, fixed:** a document pasted without a title
  line got its first rule as its title. Now the title comes from the document
  name in that case (new test).
- **Document titles are read as conditions.** B's titles say "(enterprise
  accounts)", and Claude added "if this customer isn't an enterprise account,
  the policy doesn't say". The title meant the company's policy set, not a
  customer type. Titles are embedded with every rule, so their wording matters.
- **ChatGPT said "Your role: Member"** for company A. D1 says admin, and that
  answer shows no tool call, so it was not from `list_my_companies`. A model
  can answer from memory instead of calling the tool.
- **ChatGPT added a product photo** that my server never sent (the tool returns
  only text). Anything shown beside a tool result is not necessarily from the
  server.
- The step-08 Neon branches were made from step-07-dev, so they didn't have
  step 07's deployed companies. That was fine, because step 08 has a new D1
  and new companies.

## Practice

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 A, 7 D, 8 B, 9 C, 10 D

## Reflection

- What I learned: I learned how semantic search, vector embeddings, similarity thresholds, and hybrid search work. Testing product codes showed me that combining keyword search with semantic search can produce more accurate results.
- What was hard and how I got past it: The most difficult part was setting up the embedding system, fixing Neon connection strings, and handling missing company data in database branches. I learned to investigate errors carefully and verify the actual database state before making changes.
- What I will learn next on my own: I also learned the importance of source citations, automated evaluations, and testing AI-generated answers. In the future, I want to learn more about RAG systems, vector databases, search optimization, and reliable AI applications.
