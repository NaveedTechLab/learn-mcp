// ---------------------------------------------------------------------------
// Search by meaning, inside ONE company (book lessons 19.13 to 19.15).
//
// Every function here takes a client that is ALREADY inside the caller's
// company transaction (forTenant in src/db.ts, through ctx.db in the tools,
// or the owner scripts' own transaction with the company set). Row-level
// security (db/migrations/009) hides every other company's passages; the
// org_id = $1 filter below is the first lock, RLS the second.
//
// No Cloudflare imports and only .ts imports, so the Node scripts can use it.
// ---------------------------------------------------------------------------

import type pg from "pg";
import { BGE_M3, type Embedder, TEST_EMBEDDER_MODEL, toVectorLiteral } from "./embeddings.ts";
import { passageEmbeddingText, type SplitDocument } from "./policies.ts";

/** A client inside a company transaction (the shape of TenantClient in src/db.ts). */
export type Queryable = Pick<pg.Client, "query">;

/**
 * The lowest similarity (1 - cosine distance) a passage needs to count as an
 * answer. Below it the search ABSTAINS rather than offer the closest wrong
 * rule (lesson 19.15). One per model, because each model spreads its scores
 * differently. Tuned with `npm run eval:retrieval` (see NOTES.md).
 */
export const POLICY_THRESHOLD: Record<string, number> = {
  [BGE_M3]: 0.48,
  [TEST_EMBEDDER_MODEL]: 0.2,
};

/** Products are described in one sentence each, so scores run lower than for rules. */
export const PRODUCT_THRESHOLD: Record<string, number> = {
  [BGE_M3]: 0.45,
  [TEST_EMBEDDER_MODEL]: 0.2,
};

export function thresholdFor(table: Record<string, number>, model: string): number {
  const t = table[model];
  if (t === undefined) throw new Error(`No similarity threshold is set for the embeddings model ${model}.`);
  return t;
}

export const TOP_K = 3;

export interface PolicyHit {
  document: string;
  title: string;
  line: number;
  text: string;
  /** 1 - cosine distance, rounded to 3 places. Higher is closer. */
  similarity: number;
}

export interface PolicySearch {
  abstained: boolean;
  threshold: number;
  /** The closest passage's similarity, even when it was below the threshold (for tuning). */
  best_similarity: number | null;
  passages: PolicyHit[];
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/**
 * The three nearest passages of the company, by cosine distance (<=>), among
 * vectors made by the SAME model as the question's. Only passages at or above
 * the threshold are returned; if none is, the search abstains.
 *
 * At this size Postgres scans the company's passages exactly (see
 * EXPLAIN in NOTES.md); the HNSW index from migration 010 takes over when
 * the table grows.
 */
export async function searchPolicies(
  client: Queryable,
  orgId: string,
  question: number[],
  model: string,
  threshold: number = thresholdFor(POLICY_THRESHOLD, model),
  limit: number = TOP_K,
): Promise<PolicySearch> {
  const { rows } = await client.query<{ document_id: string; title: string; line: number; content: string; similarity: number }>(
    `SELECT p.document_id, d.title, p.line, p.content,
            1 - (p.embedding <=> $2::vector) AS similarity
       FROM policy_passages p
       JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
      WHERE p.org_id = $1 AND p.embedding_model = $3
      ORDER BY p.embedding <=> $2::vector, p.document_id, p.line
      LIMIT $4`,
    [orgId, toVectorLiteral(question), model, limit],
  );
  const hits = rows.map((r) => ({ document: r.document_id, title: r.title, line: r.line, text: r.content, similarity: round(Number(r.similarity)) }));
  const passages = hits.filter((h) => h.similarity >= threshold);
  return { abstained: passages.length === 0, threshold, best_similarity: hits[0]?.similarity ?? null, passages };
}

export interface ProductHit {
  sku: string | null;
  name: string;
  description: string;
  list_price: string;
  /** null when the product was found by its exact code or name, not by meaning. */
  similarity: number | null;
  matched_by: "code" | "meaning";
}

export interface ProductSearch {
  abstained: boolean;
  threshold: number;
  products: ProductHit[];
}

/** A SKU-shaped code, like FTB-2003. Embeddings miss codes; words find them exactly. */
export const SKU_PATTERN = /\b[A-Za-z]{3}-\d{4}\b/g;

/**
 * Finds products by meaning from their descriptions. Hybrid search: when the
 * query contains a product code, the exact match by WORDS comes first, then
 * the nearest by MEANING (kept because the product question set showed codes
 * fail by meaning alone; see NOTES.md). `useWords: false` turns the word half
 * off, for that comparison.
 */
export async function findProducts(
  client: Queryable,
  orgId: string,
  query: string,
  vector: number[],
  model: string,
  options: { limit?: number; useWords?: boolean; threshold?: number } = {},
): Promise<ProductSearch> {
  const limit = options.limit ?? 5;
  const threshold = options.threshold ?? thresholdFor(PRODUCT_THRESHOLD, model);
  const results: ProductHit[] = [];

  const codes = [...new Set((query.match(SKU_PATTERN) ?? []).map((c) => c.toUpperCase()))];
  if (options.useWords !== false && codes.length > 0) {
    const { rows } = await client.query<{ sku: string; name: string; description: string | null; list_price: string }>(
      `SELECT sku, name, description, list_price::text FROM products
        WHERE org_id = $1 AND sku = ANY($2::text[]) ORDER BY sku`,
      [orgId, codes],
    );
    for (const r of rows) results.push({ sku: r.sku, name: r.name, description: r.description ?? "", list_price: r.list_price, similarity: null, matched_by: "code" });
  }

  const { rows } = await client.query<{ sku: string | null; name: string; description: string; list_price: string; similarity: number }>(
    `SELECT sku, name, description, list_price::text,
            1 - (description_embedding <=> $2::vector) AS similarity
       FROM products
      WHERE org_id = $1 AND description_model = $3
      ORDER BY description_embedding <=> $2::vector, name
      LIMIT $4`,
    [orgId, toVectorLiteral(vector), model, limit],
  );
  for (const r of rows) {
    const similarity = round(Number(r.similarity));
    if (similarity < threshold) continue;
    if (results.some((p) => p.name === r.name)) continue;
    results.push({ sku: r.sku, name: r.name, description: r.description, list_price: r.list_price, similarity, matched_by: "meaning" });
  }
  const products = results.slice(0, limit);
  return { abstained: products.length === 0, threshold, products };
}

/**
 * Replaces one document of the company: deletes the old version (its
 * passages go with it, ON DELETE CASCADE) and stores the new one, inside the
 * caller's ONE transaction, so a search never sees half a document. The
 * vectors are made BEFORE the transaction opens: a network call must not hold
 * a transaction (and its connection) open.
 */
export async function replaceDocument(
  client: Queryable,
  orgId: string,
  doc: SplitDocument,
  vectors: number[][],
  model: string,
  updatedBy: string,
): Promise<{ replaced: boolean; passages: number }> {
  if (vectors.length !== doc.passages.length) throw new Error("One vector per passage is required.");
  const removed = await client.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, doc.documentId]);
  await client.query(
    "INSERT INTO policy_documents (org_id, document_id, title, line_count, updated_by) VALUES ($1, $2, $3, $4, $5)",
    [orgId, doc.documentId, doc.title, doc.lineCount, updatedBy],
  );
  await client.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     SELECT $1, $2, t.line, t.content, t.embedding::vector, $6
       FROM unnest($3::int[], $4::text[], $5::text[]) AS t(line, content, embedding)`,
    [orgId, doc.documentId, doc.passages.map((p) => p.line), doc.passages.map((p) => p.content), vectors.map(toVectorLiteral), model],
  );
  return { replaced: (removed.rowCount ?? 0) > 0, passages: doc.passages.length };
}

/** Embeds a split document's passages (title + rule) with one embedder. */
export function embedPassages(embedder: Embedder, doc: SplitDocument): Promise<number[][]> {
  return embedder.embed(doc.passages.map((p) => passageEmbeddingText(doc.title, p)));
}

export interface ProductToEmbed {
  product_id: number;
  /** What is embedded: the name and the description together. */
  text: string;
}

/** Products of the company with a description but no vector from this model yet. */
export async function productsToEmbed(client: Queryable, orgId: string, model: string): Promise<ProductToEmbed[]> {
  const { rows } = await client.query<{ product_id: number; name: string; description: string }>(
    `SELECT product_id, name, description FROM products
      WHERE org_id = $1 AND description IS NOT NULL AND description_model IS DISTINCT FROM $2
      ORDER BY product_id`,
    [orgId, model],
  );
  return rows.map((r) => ({ product_id: r.product_id, text: `${r.name}: ${r.description}` }));
}

/**
 * Stores product description vectors. OWNER only (the embed script and test
 * set-up): the connector may not change products.
 */
export async function saveProductVectors(client: Queryable, orgId: string, products: ProductToEmbed[], vectors: number[][], model: string): Promise<number> {
  if (vectors.length !== products.length) throw new Error("One vector per product is required.");
  for (let i = 0; i < products.length; i++) {
    await client.query(
      "UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2",
      [orgId, products[i].product_id, toVectorLiteral(vectors[i]), model],
    );
  }
  return products.length;
}
