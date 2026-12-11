// npm run neon:migrate          -> applies db/migrations to every tenant database on the dev branch
// npm run neon:migrate:staging  -> the same on the staging branch
// npm run neon:migrate:prod     -> the same on the main branch (production)
//
// "Every tenant database" is the list in src/tenant-databases.ts: the shared
// database and each dedicated one. They all get the same numbered migrations
// in one run, so no dedicated database can fall behind (book lesson 19.6).
// The run stops at the first database that fails, and says which.
//
// Runs as the owner role, from .env. Migrations change the schema, which the
// connector role (stockroom_app) is not allowed to do.
import { TENANT_DATABASES } from "../src/tenant-databases.ts";
import { BRANCH, connectOwner, targetFromArgs } from "./owner-db.ts";
import { runMigrations } from "./migrations.ts";

const target = targetFromArgs();
for (const tenantDb of TENANT_DATABASES) {
  const { client, host, database } = await connectOwner(target, tenantDb.database);
  try {
    console.log(`Migrating ${database} (${tenantDb.tier}, ${tenantDb.binding}) on the ${BRANCH[target]} branch, ${host}`);
    const { applied, skipped } = await runMigrations(client, undefined, (line) => console.log(`  ${line}`));
    console.log(`  Done. Applied ${applied.length}: ${applied.join(", ") || "none"}. Already applied: ${skipped.length}.`);
  } catch (error) {
    console.error(`  ${database}: ${(error as Error).message}`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
  if (process.exitCode) break;
}
