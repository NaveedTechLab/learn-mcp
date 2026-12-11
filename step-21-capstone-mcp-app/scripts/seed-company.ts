// npm run neon:seed-company -- <orgId> [distributor|retailer]          -> seeds the demo stockroom on the dev branch
// npm run neon:seed-company -- <orgId> [distributor|retailer] --staging -> the same on the staging branch
// npm run neon:seed-company -- <orgId> [distributor|retailer] --prod    -> the same on main, which production uses
//
// The two demo companies: "distributor" (sports goods, four suppliers, one of
// them with a planted prompt-injection note) and "retailer" (groceries and
// home goods). Each gets 12 products, opening stock, a week of sales and three
// purchase orders (received, approved, waiting for approval).
//
// Your company's id (orgId) is in D1. Find it with:
//   npx wrangler d1 execute learn-mcp-step-21-auth --remote --command "SELECT id, name FROM organization"
// It never overwrites: a company that already has suppliers is left alone.
//
// Row-level security is FORCED, so even the owner sees no rows unless a
// company is set. seed_inventory_company (db/migrations/006) sets
// app.tenant_id itself, per transaction, so this runs it inside one.
import { BRANCH, connectOwner, targetFromArgs } from "./owner-db.ts";

const [orgId, variantArg] = process.argv.slice(2);
if (!orgId || orgId.startsWith("--")) {
  console.error("Usage: npm run neon:seed-company -- <orgId> [distributor|retailer] [--staging|--prod]");
  process.exit(1);
}
const variant = variantArg && !variantArg.startsWith("--") ? variantArg : "distributor";
if (variant !== "distributor" && variant !== "retailer") {
  console.error(`The variant must be distributor or retailer, not ${variant}.`);
  process.exit(1);
}
const target = targetFromArgs();

const { client } = await connectOwner(target);
try {
  await client.query("BEGIN");
  // Parameters ($1, $2), never string building: the id is data, not SQL.
  const { rows } = await client.query<{ added: number }>("SELECT seed_inventory_company($1, $2) AS added", [orgId, variant]);
  await client.query("COMMIT");
  const added = rows[0].added;
  console.log(added > 0 ? `Seeded the ${variant} demo (${added} products) into company ${orgId} on ${BRANCH[target]}.` : `Company ${orgId} already has data on ${BRANCH[target]}; nothing seeded.`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
}
