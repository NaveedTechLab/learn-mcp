// The test database. The test run OWNS it: every run drops it, creates it
// again and applies db/migrations, so tests hit real Postgres with the real
// schema, the real connector role and the real row-level security policies
// (a mock could never catch a wrong SQL statement or a missing policy).
//
// By default it lives in the Docker container started by `npm run test:db:start`
// (postgres:17 on 127.0.0.1:55438). Set TEST_DATABASE_ADMIN_URL to use another
// Postgres you own; only the database named below is ever dropped.
//
// Two ways in, like production:
//   - testDatabaseUrl(): the superuser (set-up, and the query check, which
//     needs a role that bypasses row-level security on purpose);
//   - testConnectorUrl(): stockroom_app, what the Worker uses (through the
//     HYPERDRIVE binding in tests), with no BYPASSRLS.
import pg from "pg";
import { runMigrations } from "../scripts/migrations.ts";

// Two databases, like production: the SHARED one (most companies) and a
// DEDICATED one (an enterprise company), each with the same migrations.
export const TEST_DB_NAME = "learn_mcp_step15_test";
export const TEST_DEDICATED_DB_NAME = "learn_mcp_step15_test_dedicated";
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://postgres:test@127.0.0.1:55438/postgres";
// Test-only password for the connector role on the throwaway test databases.
const CONNECTOR_TEST_PASSWORD = "connector-test-only";

export function testDatabaseUrl(name: string = TEST_DB_NAME): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  return url.toString();
}

export function testConnectorUrl(name: string = TEST_DB_NAME): string {
  const url = new URL(testDatabaseUrl(name));
  url.username = "stockroom_app";
  url.password = CONNECTOR_TEST_PASSWORD;
  return url.toString();
}

/** Vitest globalSetup: runs once, in Node, before any test file. */
export default async function setup(): Promise<void> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  admin.on("error", () => {});
  try {
    await admin.connect();
  } catch {
    throw new Error("The test Postgres is not running on 127.0.0.1:55438. Start Docker Desktop, then run: npm run test:db:start");
  }
  try {
    for (const name of [TEST_DB_NAME, TEST_DEDICATED_DB_NAME]) {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${name}`);
    }
  } finally {
    await admin.end();
  }
  // The same numbered migrations on every tenant database, as
  // `npm run neon:migrate` does on Neon.
  for (const name of [TEST_DB_NAME, TEST_DEDICATED_DB_NAME]) {
    const client = new pg.Client({ connectionString: testDatabaseUrl(name) });
    await client.connect();
    try {
      await runMigrations(client);
      // Like `npm run neon:connector`, with a test-only password. The role
      // belongs to the whole Postgres instance, so this covers both databases.
      await client.query(`ALTER ROLE stockroom_app WITH PASSWORD ${client.escapeLiteral(CONNECTOR_TEST_PASSWORD)}`);
      // Step 20: every test company starts on the Free plan (no company_plans
      // row). The suites that are not about billing make far more than 100
      // calls per company, so the test Free plan gets a very high limit.
      // test/billing.test.ts sets the limits it needs itself.
      await client.query("UPDATE plans SET monthly_units = 1000000 WHERE id = 'free'");
    } finally {
      await client.end();
    }
  }
}
