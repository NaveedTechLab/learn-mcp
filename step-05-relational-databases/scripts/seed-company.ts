// npm run neon:seed-company -- <orgId>          -> copies the demo sales into your company on the dev branch
// npm run neon:seed-company -- <orgId> --prod   -> the same on the step-05 branch the Worker uses
//
// Your company's id (orgId) is in D1. Find it with:
//   npx wrangler d1 execute learn-mcp-step-05-auth --remote --command "SELECT id, name FROM organization"
// It never overwrites: a company that already has data is left alone.
import pg from "pg";

const orgId = process.argv[2];
const prod = process.argv.includes("--prod");
if (!orgId || orgId.startsWith("--")) {
  console.error("Usage: npm run neon:seed-company -- <orgId> [--prod]");
  process.exit(1);
}
const variable = prod ? "MIGRATE_DATABASE_URL" : "DATABASE_URL";
const url = process.env[variable];
if (!url || url.includes("USER:PASSWORD")) {
  console.error(`${variable} is not set in .dev.vars.`);
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error("database connection error:", error.message));
try {
  await client.connect();
} catch (error) {
  console.error(`Could not connect to the database: ${(error as Error).message}`);
  process.exit(1);
}
try {
  // A parameter ($1), never string building: the id is data, not SQL.
  const { rows } = await client.query<{ copied: number }>("SELECT copy_demo_company($1) AS copied", [orgId]);
  const copied = rows[0].copied;
  console.log(copied > 0 ? `Copied ${copied} demo orders into company ${orgId}.` : `Company ${orgId} already has data; nothing copied.`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
}
