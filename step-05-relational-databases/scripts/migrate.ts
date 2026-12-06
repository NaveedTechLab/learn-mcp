// npm run neon:migrate        -> applies db/migrations to DATABASE_URL (your step-05-dev branch)
// npm run neon:migrate:prod   -> applies them to MIGRATE_DATABASE_URL (the step-05 branch the Worker uses)
//
// Both values come from .dev.vars (loaded with node --env-file), so the
// connection string never appears in the command line or in git.
import pg from "pg";
import { runMigrations } from "./migrations.ts";

const target = process.argv[2] === "prod" ? "prod" : "dev";
const variable = target === "prod" ? "MIGRATE_DATABASE_URL" : "DATABASE_URL";
const url = process.env[variable];
if (!url || url.includes("USER:PASSWORD")) {
  console.error(`${variable} is not set in .dev.vars. Paste the Neon connection string for the ${target === "prod" ? "step-05" : "step-05-dev"} branch there.`);
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error("database connection error:", error.message));
try {
  await client.connect();
} catch (error) {
  // Only the message: the error object can carry connection details.
  console.error(`Could not connect to the ${target} database: ${(error as Error).message}`);
  process.exit(1);
}
try {
  // Show which database we are about to change, without the password.
  const host = new URL(url).hostname;
  console.log(`Migrating ${target} database on ${host}`);
  const { applied, skipped } = await runMigrations(client, undefined, (line) => console.log(line));
  console.log(`Done. Applied ${applied.length}: ${applied.join(", ") || "none"}. Already applied: ${skipped.length}.`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
}
