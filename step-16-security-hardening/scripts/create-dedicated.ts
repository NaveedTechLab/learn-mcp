// npm run neon:create-dedicated        -> creates each dedicated database on the step-16-dev branch
// npm run neon:create-dedicated -- prod -> the same on the step-16 branch
//
// A dedicated tenant database is a separate Postgres database on the branch,
// owned by neondb_owner (the silo model, book lesson 19.7). Its name comes
// from src/tenant-databases.ts. Creating one that already exists does nothing.
// Then run npm run neon:migrate (or :prod) to give it the same schema.
import { TENANT_DATABASES } from "../src/tenant-databases.ts";
import { BRANCH, connectOwner, targetFromArgs } from "./owner-db.ts";

const target = targetFromArgs();
const { client } = await connectOwner(target);
try {
  for (const { database, tier } of TENANT_DATABASES) {
    if (tier !== "dedicated") continue;
    const exists = (await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [database])).rowCount;
    if (exists) {
      console.log(`${database} already exists on ${BRANCH[target]}.`);
      continue;
    }
    // CREATE DATABASE can't take a $1 parameter; the name is a fixed,
    // reviewed constant, quoted as an identifier.
    await client.query(`CREATE DATABASE ${client.escapeIdentifier(database)}`);
    console.log(`Created ${database} on ${BRANCH[target]}. Next: npm run neon:migrate${target === "prod" ? ":prod" : ""}`);
  }
} catch (error) {
  console.error((error as Error).message);
  console.error("If Neon refused, create the database in the Neon console instead (Branches > the branch > Databases > New database, owner neondb_owner).");
  process.exitCode = 1;
} finally {
  await client.end();
}
