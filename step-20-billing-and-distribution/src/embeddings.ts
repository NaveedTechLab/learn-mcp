// ---------------------------------------------------------------------------
// Embeddings: text in, one vector of 1,024 numbers per text out.
//
// ONE model for both sides. Passages and questions must be embedded by the
// same model: a vector only means something next to vectors from the same
// model, even when another model returns the same length (book lesson 19.14,
// practice question 1). Every stored vector records the model that made it,
// and a search only compares vectors of the current model.
//
// Three embedders, one interface:
//   workersAiEmbedder(env.AI)   the Worker: bge-m3 through the AI binding
//   restEmbedder(account,token) the Node scripts on YOUR machine (npm run
//                               embed / eval:retrieval): the same model
//                               through the Workers AI REST API
//   testEmbedder                unit tests and CI: deterministic, no network,
//                               no Cloudflare login (field guide F4)
//
// No Cloudflare imports and only relative imports with a .ts extension, so
// the Node scripts can import this file too.
// ---------------------------------------------------------------------------

export const EMBEDDING_DIMENSIONS = 1024;
export const BGE_M3 = "@cf/baai/bge-m3";
export const TEST_EMBEDDER_MODEL = "test-hash-v1";

export interface Embedder {
  /** Recorded next to every vector, and used to compare only like with like. */
  model: string;
  /** One vector per text, in the same order. */
  embed(texts: string[]): Promise<number[][]>;
}

export class EmbeddingError extends Error {}

// Workers AI accepts a batch of texts per call; keep batches small.
const BATCH = 50;

/**
 * Fails LOUDLY unless there is exactly one vector per text and every vector
 * has 1,024 finite numbers. A wrong length would otherwise be refused by the
 * vector(1024) column much later, or (worse) a model swap would go unnoticed.
 */
export function checkVectors(vectors: unknown, expected: number, model: string): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new EmbeddingError(`${model} returned ${Array.isArray(vectors) ? vectors.length : "no"} vector(s) for ${expected} text(s).`);
  }
  vectors.forEach((v, i) => {
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS) {
      throw new EmbeddingError(`${model} returned a vector of ${Array.isArray(v) ? v.length : "no"} numbers for text ${i}; expected ${EMBEDDING_DIMENSIONS}.`);
    }
    if (!v.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new EmbeddingError(`${model} returned a vector with a value that is not a number for text ${i}.`);
    }
  });
  return vectors as number[][];
}

async function inBatches(texts: string[], run: (batch: string[]) => Promise<unknown>, model: string): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    out.push(...checkVectors(await run(batch), batch.length, model));
  }
  return out;
}

/** The shape bge-m3 returns for { text: [...] }. */
interface BgeM3Output {
  shape?: number[];
  data?: number[][];
}

/** bge-m3 through the Worker's AI binding (wrangler.jsonc "ai"). */
export function workersAiEmbedder(ai: Ai): Embedder {
  return {
    model: BGE_M3,
    embed: (texts) =>
      inBatches(
        texts,
        async (batch) => {
          try {
            // The model's typed input is a union; { text } is the plain embeddings form.
            const output = (await ai.run(BGE_M3, { text: batch } as never)) as BgeM3Output;
            return output.data;
          } catch (error) {
            console.error("workers ai embed failed:", (error as Error).message);
            throw new EmbeddingError("The embeddings model could not be reached just now.");
          }
        },
        BGE_M3,
      ),
  };
}

/** bge-m3 through the Workers AI REST API, for the Node scripts. The token is never printed. */
export function restEmbedder(accountId: string, token: string): Embedder {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${BGE_M3}`;
  return {
    model: BGE_M3,
    embed: (texts) =>
      inBatches(
        texts,
        async (batch) => {
          const res = await fetch(url, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ text: batch }),
          });
          const body = (await res.json().catch(() => ({}))) as { success?: boolean; result?: BgeM3Output; errors?: Array<{ message: string }> };
          if (!res.ok || !body.success) {
            const why = body.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`;
            throw new EmbeddingError(`Workers AI refused the request: ${why}. Check WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in .env.`);
          }
          return body.result?.data;
        },
        BGE_M3,
      ),
  };
}

// ---------------------------------------------------------------------------
// The test embedder: deterministic, offline, and honest about what it is.
//
// It hashes each word into one of 1,023 slots ("feature hashing") and
// normalizes the result, so its similarity is roughly WORD OVERLAP. It knows
// nothing about meaning: "money back" is not close to "refund" for it. That is
// fine for tests (same input, same vector, every time, with no network), and
// it is why the measured run uses the real model. Slot 1,023 is set only for
// a text with no words, so no vector is all zeros (cosine of a zero vector is
// undefined).
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set(
  "a an and are as at be by can could do does for from has have how i if in is it its may me my of on or our than that the their them then there these they this to was we what when which who why will with would you your".split(" "),
);

/** Lowercase words, without stop words, with a crude plural/tense trim. */
export function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((w) => !STOP_WORDS.has(w))
    .map((w) => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, "") : w));
}

/** FNV-1a: a small, stable 32-bit hash. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function testVector(text: string): number[] {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const tokens = words(text);
  if (tokens.length === 0) {
    v[EMBEDDING_DIMENSIONS - 1] = 1;
    return v;
  }
  for (const w of tokens) {
    const h = hash(w);
    v[h % (EMBEDDING_DIMENSIONS - 1)] += h & 0x80000000 ? -1 : 1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

export const testEmbedder: Embedder = {
  model: TEST_EMBEDDER_MODEL,
  embed: async (texts) => checkVectors(texts.map(testVector), texts.length, TEST_EMBEDDER_MODEL),
};

/** Cosine similarity (1 = same direction). pgvector's <=> is 1 minus this. */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** pgvector's text form of a vector: '[0.1,0.2,...]'. Passed as a parameter, never pasted into SQL. */
export function toVectorLiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}
