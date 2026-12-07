// Connects as the OWNER role (neondb_owner) for the Node scripts: migrations,
// seeding and setting the connector's password. The Worker never uses this.
//
// The connection strings come from the git-ignored .env (node --env-file=.env),
// so they never appear on the command line, in git or in the output: only the
// host is printed, never the user or password.
import pg from "pg";

export type Target = "dev" | "prod";

export const BRANCH: Record<Target, string> = { dev: "step-06-dev", prod: "step-06" };
const VARIABLE: Record<Target, string> = { dev: "OWNER_DEV_DATABASE_URL", prod: "OWNER_PROD_DATABASE_URL" };

export function targetFromArgs(): Target {
  return process.argv.includes("prod") || process.argv.includes("--prod") ? "prod" : "dev";
}

export async function connectOwner(target: Target): Promise<{ client: pg.Client; host: string }> {
  const variable = VARIABLE[target];
  const url = process.env[variable];
  if (!url || url.includes("PASSWORD@HOST")) {
    console.error(`${variable} is not set in .env. Paste the neondb_owner connection string of the Neon ${BRANCH[target]} branch there (see .env.example).`);
    process.exit(1);
  }
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error("database connection error:", error.message));
  try {
    await client.connect();
  } catch (error) {
    // Only the message: the error object can carry connection details.
    console.error(`Could not connect to the ${BRANCH[target]} branch: ${(error as Error).message}`);
    process.exit(1);
  }
  return { client, host: new URL(url).hostname };
}
