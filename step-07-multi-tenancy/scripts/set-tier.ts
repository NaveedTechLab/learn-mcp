// npm run tenant:set-tier -- <orgId> dedicated [--prod]  -> the company's data lives in the dedicated database
// npm run tenant:set-tier -- <orgId> shared    [--prod]  -> back to the shared database (the default)
// npm run tenant:set-tier -- <orgId> show      [--prod]  -> print where it lives now
//
// Writes the company's row in the SHARED database's tenants table, which the
// Worker's tenant router reads on every request. Only the owner can (the
// connector role may read its own row, never change it).
//
// It does NOT move data between databases. Moving a live company is a
// migration project of its own (copy, verify, switch, delete), so this
// refuses when the company already has sales in the database it would leave.
// Set the tier first, then seed (npm run neon:seed-company).
import { SHARED_BINDING, TENANT_DATABASES } from "../src/tenant-databases.ts";
import { BRANCH, connectOwner, targetFromArgs } from "./owner-db.ts";
import { databaseOf, readPlacement } from "./tenant-placement.ts";

const [orgId, wanted] = process.argv.slice(2);
if (!orgId || orgId.startsWith("--") || !["dedicated", "shared", "show"].includes(wanted ?? "")) {
  console.error("Usage: npm run tenant:set-tier -- <orgId> dedicated|shared|show [--prod]");
  process.exit(1);
}
const target = targetFromArgs();
const dedicated = TENANT_DATABASES.find((d) => d.tier === "dedicated");
if (!dedicated) throw new Error("src/tenant-databases.ts lists no dedicated database.");

const shared = await connectOwner(target);
try {
  const current = await readPlacement(shared.client, orgId);
  console.log(`Company ${orgId} on ${BRANCH[target]}: ${current.tier} tier, database ${databaseOf(current)} (${current.binding}).`);
  if (wanted === "show" || wanted === current.tier) process.exit(0);

  // Does it have sales where it lives now? Then refuse to move it.
  const here = await connectOwner(target, databaseOf(current));
  try {
    await here.client.query("BEGIN READ ONLY");
    await here.client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const orders = (await here.client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n;
    await here.client.query("COMMIT");
    if (orders > 0) {
      console.error(`Refused: the company has ${orders} order(s) in ${databaseOf(current)}. This script does not move data. Use a company with no sales yet.`);
      process.exit(1);
    }
  } finally {
    await here.client.end();
  }

  await shared.client.query("BEGIN");
  await shared.client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  if (wanted === "dedicated") {
    await shared.client.query(
      `INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', $2)
       ON CONFLICT (org_id) DO UPDATE SET tier = 'dedicated', db_binding = EXCLUDED.db_binding`,
      [orgId, dedicated.binding],
    );
  } else {
    // No row means the shared tier.
    await shared.client.query("DELETE FROM tenants WHERE org_id = $1", [orgId]);
  }
  await shared.client.query("COMMIT");
  const binding = wanted === "dedicated" ? dedicated.binding : SHARED_BINDING;
  console.log(`Done: company ${orgId} is now on the ${wanted} tier (${binding}). Its next request goes there.`);
} catch (error) {
  await shared.client.query("ROLLBACK").catch(() => {});
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await shared.client.end();
}
