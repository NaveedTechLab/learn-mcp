// npm run eval:retrieval                        the real model (bge-m3 via Workers AI, your wrangler login)
// npm run eval:retrieval -- --embedder=test --check   what CI runs: the test embedder, fail on a drop
// npm run eval:retrieval -- --sweep             found/abstain at every threshold, to tune it
// npm run eval:retrieval -- --threshold=0.6     try one threshold without changing the code
// npm run eval:retrieval -- --write-baseline    record this run as the new floor (a deliberate choice)
// npm run eval:retrieval -- --products <orgId>  product search by meaning vs hybrid, on the step-20-dev branch
//
// The question set is evals/retrieval.json (book lesson 19.16). For each
// company it splits that company's policy set exactly as the Worker does
// (src/policies.ts), embeds the passages and the questions with ONE model,
// takes the three nearest passages, applies the threshold, and scores the run
// (scripts/retrieval-score.ts). The ranking here is in memory, an exact scan
// like Postgres does at this size; the Worker tests run the same question set
// through the real search_sales_policy tool and pgvector (test/retrieval.test.ts).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cosineSimilarity } from "../src/embeddings.ts";
import { passageEmbeddingText, splitDocument } from "../src/policies.ts";
import { findProducts, POLICY_THRESHOLD, thresholdFor, TOP_K } from "../src/retrieval.ts";
import { connectOwner } from "./owner-db.ts";
import { readPolicySet } from "./policy-sets.ts";
import { scriptEmbedder } from "./script-embedder.ts";
import { type Baseline, compareWithBaseline, type EvalSet, type QuestionResult, scoreRun } from "./retrieval-score.ts";

const EVALS = path.join(import.meta.dirname, "..", "evals");
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const flag = (name: string) => process.argv.includes(`--${name}`);

const { embedder, close } = await scriptEmbedder();

if (flag("products")) {
  try {
    await productExperiment();
  } finally {
    await close();
  }
  process.exit(process.exitCode ?? 0);
}

const set = JSON.parse(readFileSync(path.join(EVALS, "retrieval.json"), "utf8")) as EvalSet;

// Embed every company's passages and every question once; thresholds are then free to vary.
interface Ranked {
  id: string;
  hits: Array<{ document: string; line: number; similarity: number }>;
}
const ranked: Ranked[] = [];
for (const [company, { policy_set }] of Object.entries(set.companies)) {
  const passages = readPolicySet(policy_set).flatMap(({ documentId, text }) => {
    const doc = splitDocument(documentId, text);
    return doc.passages.map((p) => ({ document: documentId, line: p.line, text: passageEmbeddingText(doc.title, p) }));
  });
  const questions = set.questions.filter((q) => q.company === company);
  const vectors = await embedder.embed([...passages.map((p) => p.text), ...questions.map((q) => q.question)]).catch(async (e) => {
    await close();
    throw e;
  });
  const passageVectors = vectors.slice(0, passages.length);
  questions.forEach((q, i) => {
    const qv = vectors[passages.length + i];
    const hits = passages
      .map((p, j) => ({ document: p.document, line: p.line, similarity: Math.round(cosineSimilarity(qv, passageVectors[j]) * 1000) / 1000 }))
      // The same order as the SQL: nearest first, then document and line.
      .sort((x, y) => y.similarity - x.similarity || x.document.localeCompare(y.document) || x.line - y.line)
      .slice(0, TOP_K);
    ranked.push({ id: q.id, hits });
  });
}

await close();

function resultsAt(threshold: number): QuestionResult[] {
  return ranked.map((r) => {
    const passages = r.hits.filter((h) => h.similarity >= threshold);
    return { id: r.id, abstained: passages.length === 0, passages };
  });
}

if (flag("sweep")) {
  console.log(`Threshold sweep, ${embedder.model}:  threshold | found in top 3 | correct abstentions | false abstentions`);
  for (let t = 0.1; t <= 0.851; t += 0.025) {
    const s = scoreRun(set.questions, resultsAt(t));
    console.log(`  ${t.toFixed(3)}  |  ${s.found_in_top3}/${s.answerable}  |  ${s.abstention}/${s.off_topic}  |  ${s.false_abstentions}`);
  }
}

const threshold = arg("threshold") ? Number(arg("threshold")) : thresholdFor(POLICY_THRESHOLD, embedder.model);
const score = scoreRun(set.questions, resultsAt(threshold));

console.log(`\nRetrieval eval: ${set.questions.length} questions, model ${embedder.model}, threshold ${threshold}`);
for (const r of ranked) {
  const q = set.questions.find((x) => x.id === r.id)!;
  const expect = q.expect === "abstain" ? "abstain" : `${q.expect.document}:${q.expect.line}`;
  const top = r.hits.map((h) => `${h.document}:${h.line} (${h.similarity.toFixed(3)})`).join(", ");
  console.log(`  ${r.id}  expect ${expect.padEnd(18)} top: ${top}`);
}
console.log(`\nfound in top 3:      ${score.found_in_top3}/${score.answerable}`);
console.log(`correct abstentions: ${score.abstention}/${score.off_topic}`);
console.log(`false abstentions:   ${score.false_abstentions}`);
for (const m of score.misses) console.log(`  miss: ${m}`);

const baselinePath = path.join(EVALS, "baseline.json");
const baselines = JSON.parse(readFileSync(baselinePath, "utf8")) as Record<string, Baseline & { threshold: number }>;
if (flag("write-baseline")) {
  baselines[embedder.model] = { found_in_top3: score.found_in_top3, abstention: score.abstention, threshold };
  writeFileSync(baselinePath, `${JSON.stringify(baselines, null, 2)}\n`);
  console.log(`\nWrote the baseline for ${embedder.model} to evals/baseline.json.`);
}
if (flag("check")) {
  const baseline = baselines[embedder.model];
  if (!baseline) {
    console.error(`\nNo baseline for ${embedder.model} in evals/baseline.json.`);
    process.exit(1);
  }
  const problems = compareWithBaseline(score, baseline);
  if (problems.length) {
    console.error(`\nFAIL: retrieval got worse than the baseline: ${problems.join("; ")}.`);
    process.exit(1);
  }
  console.log(`\nPASS: at or above the baseline (found ${baseline.found_in_top3}, abstained ${baseline.abstention}).`);
}

// ---------------------------------------------------------------------------
// Products: search by meaning alone, versus hybrid (words for codes + meaning),
// through the real SQL on the step-20-dev branch, as the given company.
// ---------------------------------------------------------------------------
async function productExperiment(): Promise<void> {
  const orgId = process.argv.find((a, i) => i > 1 && !a.startsWith("--"));
  if (!orgId) {
    console.error("Usage: npm run eval:retrieval -- --products <orgId>   (a company embedded with npm run embed on step-20-dev)");
    process.exit(1);
  }
  const questions = (JSON.parse(readFileSync(path.join(EVALS, "products.json"), "utf8")) as { questions: Array<{ id: string; question: string; expect: string }> }).questions;
  const vectors = await embedder.embed(questions.map((q) => q.question));
  const { client } = await connectOwner("dev");
  try {
    for (const useWords of [false, true]) {
      let found = 0;
      console.log(`\n${useWords ? "Hybrid (words for codes + meaning)" : "Meaning only"}, ${embedder.model}:`);
      for (let i = 0; i < questions.length; i++) {
        await client.query("BEGIN READ ONLY");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        const result = await findProducts(client, orgId, questions[i].question, vectors[i], embedder.model, { limit: 3, useWords });
        await client.query("COMMIT");
        const hit = result.products.some((p) => p.name === questions[i].expect);
        if (hit) found++;
        console.log(`  ${questions[i].id} ${hit ? "found" : "MISS "}  "${questions[i].question}" -> ${result.products.map((p) => `${p.name} (${p.similarity ?? p.matched_by})`).join(", ") || "abstain"}`);
      }
      console.log(`  found in top 3: ${found}/${questions.length}`);
    }
  } finally {
    await client.end();
  }
}
