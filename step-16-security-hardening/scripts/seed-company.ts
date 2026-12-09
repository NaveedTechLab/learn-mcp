// npm run neon:seed-company -- <orgId>          -> copies the demo sales into your company on the step-16-dev branch
// npm run neon:seed-company -- <orgId> --prod   -> the same on the step-16 branch the Worker uses
//
// Your company's id (orgId) is in D1. Find it with:
//   npx wrangler d1 execute learn-mcp-step-16-auth --remote --command "SELECT id, name FROM organization"
// It never overwrites: a company that already has data is left alone.
//
// The copy goes to the company's OWN database: the tenants table in the
// shared database says whether that is the shared database or a dedicated
// one (the same rule as the Worker's tenant router). So set a company's tier
// (npm run tenant:set-tier) BEFORE seeding it.
//
// Row-level security is FORCED, so even the owner sees no rows unless a
// company is set. copy_demo_company (db/migrations/007) sets app.tenant_id
// itself, per transaction, so this script runs it inside one transaction.
import { BRANCH, connectOwner, targetFromArgs } from "./owner-db.ts";
import { databaseOf, readPlacement } from "./tenant-placement.ts";

const orgId = process.argv[2];
if (!orgId || orgId.startsWith("--") || orgId === "prod") {
  console.error("Usage: npm run neon:seed-company -- <orgId> [--prod]");
  process.exit(1);
}
const target = targetFromArgs();

const shared = await connectOwner(target);
const placement = await readPlacement(shared.client, orgId).finally(() => shared.client.end());
const database = databaseOf(placement);

const { client } = await connectOwner(target, database);
try {
  await client.query("BEGIN");
  // A parameter ($1), never string building: the id is data, not SQL.
  const { rows } = await client.query<{ copied: number }>("SELECT copy_demo_company($1) AS copied", [orgId]);
  await client.query("COMMIT");
  const copied = rows[0].copied;
  const where = `${database} (${placement.tier} tier) on ${BRANCH[target]}`;
  console.log(copied > 0 ? `Copied ${copied} demo orders into company ${orgId} in ${where}.` : `Company ${orgId} already has data in ${where}; nothing copied.`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
}
