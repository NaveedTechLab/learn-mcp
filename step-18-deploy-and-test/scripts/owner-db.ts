// Connects as the OWNER role (neondb_owner) for the Node scripts: migrations,
// seeding, tiers and setting the connector's password. The Worker never uses this.
//
// The connection strings come from the git-ignored .env (node --env-file=.env),
// so they never appear on the command line, in git or in the output: only the
// host and database name are printed, never the user or password.
//
// One owner string per BRANCH. Every tenant database on that branch (the
// shared neondb and each dedicated database) is reached by swapping the
// database name in it (src/tenant-databases.ts lists them).
import pg from "pg";

// Step 18: a third target, "staging" (its own branch, so staging data never mixes with production).
export type Target = "dev" | "staging" | "prod";

// Since step 14 the steps live in a second Neon project (the first was at its 10-branch limit).
// Step 18 has one branch per environment: step-18-dev (local), step-18-staging, step-18 (production).
export const BRANCH: Record<Target, string> = { dev: "step-18-dev", staging: "step-18-staging", prod: "step-18" };
const VARIABLE: Record<Target, string> = { dev: "OWNER_DEV_DATABASE_URL", staging: "OWNER_STAGING_DATABASE_URL", prod: "OWNER_PROD_DATABASE_URL" };
/** The connector role's password variable for each branch (Neon passwords are per branch). */
export const CONNECTOR_VARIABLE: Record<Target, string> = { dev: "CONNECTOR_PASSWORD_DEV", staging: "CONNECTOR_PASSWORD_STAGING", prod: "CONNECTOR_PASSWORD_PROD" };

export function targetFromArgs(): Target {
  if (process.argv.includes("staging") || process.argv.includes("--staging")) return "staging";
  return process.argv.includes("prod") || process.argv.includes("--prod") ? "prod" : "dev";
}

/** The owner's connection string for one database on the target branch (never printed). */
export function ownerUrl(target: Target, database?: string): URL {
  const variable = VARIABLE[target];
  const raw = process.env[variable];
  if (!raw || raw.includes("PASSWORD@HOST")) {
    console.error(`${variable} is not set in .env. Paste the neondb_owner connection string of the Neon ${BRANCH[target]} branch there (see .env.example).`);
    process.exit(1);
  }
  const url = new URL(raw);
  if (database) url.pathname = `/${database}`;
  return url;
}

export async function connectOwner(target: Target, database?: string): Promise<{ client: pg.Client; host: string; database: string }> {
  const url = ownerUrl(target, database);
  const name = url.pathname.slice(1);
  const client = new pg.Client({ connectionString: url.toString() });
  client.on("error", (error) => console.error("database connection error:", error.message));
  try {
    await client.connect();
  } catch (error) {
    // Only the message: the error object can carry connection details.
    console.error(`Could not connect to database ${name} on the ${BRANCH[target]} branch: ${(error as Error).message}`);
    process.exit(1);
  }
  return { client, host: url.hostname, database: name };
}
