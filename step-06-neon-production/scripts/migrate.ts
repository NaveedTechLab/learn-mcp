// npm run neon:migrate        -> applies db/migrations to the step-06-dev branch (OWNER_DEV_DATABASE_URL)
// npm run neon:migrate:prod   -> applies them to the step-06 branch the Worker uses (OWNER_PROD_DATABASE_URL)
//
// Runs as the owner role, from .env. Migrations change the schema, which the
// connector role (stockroom_app) is not allowed to do.
import { BRANCH, connectOwner, targetFromArgs } from "./owner-db.ts";
import { runMigrations } from "./migrations.ts";

const target = targetFromArgs();
const { client, host } = await connectOwner(target);
try {
  console.log(`Migrating the ${BRANCH[target]} branch on ${host}`);
  const { applied, skipped } = await runMigrations(client, undefined, (line) => console.log(line));
  console.log(`Done. Applied ${applied.length}: ${applied.join(", ") || "none"}. Already applied: ${skipped.length}.`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
}
