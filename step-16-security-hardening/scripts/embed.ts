// npm run embed -- <orgId> <policySet>           loads a policy set for one company on the step-16-dev branch
// npm run embed -- <orgId> <policySet> --prod    the same on the step-16 branch the Worker uses
//
// <policySet> is a folder in policies/ (standard or strict). Each company
// gets ONE set: company A standard (discounts up to 15%), company B strict
// (up to 10%). Find a company's id with:
//   npx wrangler d1 execute learn-mcp-step-16-auth --remote --command "SELECT id, name FROM organization"
//
// What it does, for that one company, in its OWN database (shared or
// dedicated, read from the tenants table like the Worker's tenant router):
//   1. splits each document into one passage per numbered rule (src/policies.ts)
//   2. copies the demo product descriptions onto the company's products, if
//      they have none yet (companies seeded before migration 009)
//   3. embeds the passages and the product descriptions with bge-m3, through
//      Workers AI (your wrangler login; see scripts/script-embedder.ts), and checks
//      every vector has 1,024 numbers
//   4. stores everything in ONE transaction with the company set, replacing
//      any earlier version of the same documents
// The network calls (step 3) happen BETWEEN transactions, never inside one.
// Runs as the OWNER role. Row-level security is forced, so every statement
// runs with app.tenant_id set to this company.
import { splitDocument } from "../src/policies.ts";
import { embedPassages, productsToEmbed, replaceDocument, saveProductVectors } from "../src/retrieval.ts";
import { BRANCH, connectOwner, targetFromArgs } from "./owner-db.ts";
import { readPolicySet } from "./policy-sets.ts";
import { scriptEmbedder } from "./script-embedder.ts";
import { databaseOf, readPlacement } from "./tenant-placement.ts";

const [orgId, setName] = process.argv.slice(2).filter((a) => !a.startsWith("--") && a !== "prod");
if (!orgId || !setName) {
  console.error("Usage: npm run embed -- <orgId> <standard|strict> [--prod]");
  process.exit(1);
}
const target = targetFromArgs();

const { embedder, close } = await scriptEmbedder();

// Split first: a bad document stops the run before anything is embedded or stored.
const documents = readPolicySet(setName).map(({ documentId, text }) => splitDocument(documentId, text));

const shared = await connectOwner(target);
const placement = await readPlacement(shared.client, orgId).finally(() => shared.client.end());
const database = databaseOf(placement);
const { client } = await connectOwner(target, database);

/** One transaction with the company set, like forTenant in src/db.ts. */
async function asCompany<T>(work: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

try {
  const where = `${database} (${placement.tier} tier) on ${BRANCH[target]}`;
  const described = await asCompany(async () => (await client.query<{ n: number }>("SELECT copy_demo_descriptions($1) AS n", [orgId])).rows[0].n);
  const products = await asCompany(() => productsToEmbed(client, orgId, embedder.model));

  // Embeddings: outside any transaction.
  const passageVectors: number[][][] = [];
  for (const doc of documents) passageVectors.push(await embedPassages(embedder, doc));
  const productVectors = products.length ? await embedder.embed(products.map((p) => p.text)) : [];

  const stored = await asCompany(async () => {
    const out = [];
    for (let i = 0; i < documents.length; i++) {
      const r = await replaceDocument(client, orgId, documents[i], passageVectors[i], embedder.model, "embed-script");
      out.push(`${documents[i].documentId}: ${r.passages} passage(s)${r.replaced ? " (replaced the previous version)" : ""}`);
    }
    await saveProductVectors(client, orgId, products, productVectors, embedder.model);
    return out;
  });

  console.log(`Company ${orgId}, ${where}, model ${embedder.model}, policy set "${setName}":`);
  for (const line of stored) console.log(`  ${line}`);
  console.log(`  product descriptions copied: ${described}; product descriptions embedded: ${products.length}`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
  await close();
}
