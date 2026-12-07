// The test database. The test run OWNS it: every run drops it, creates it
// again and applies db/migrations, so tests hit real Postgres with the real
// schema, the real connector role and the real row-level security policies
// (a mock could never catch a wrong SQL statement or a missing policy).
//
// By default it lives in the Docker container started by `npm run test:db:start`
// (postgres:17 on 127.0.0.1:55432). Set TEST_DATABASE_ADMIN_URL to use another
// Postgres you own; only the database named below is ever dropped.
//
// Two ways in, like production:
//   - testDatabaseUrl(): the superuser (set-up, and the query check, which
//     needs a role that bypasses row-level security on purpose);
//   - testConnectorUrl(): stockroom_app, what the Worker uses (through the
//     HYPERDRIVE binding in tests), with no BYPASSRLS.
import pg from "pg";
import { runMigrations } from "../scripts/migrations.ts";

export const TEST_DB_NAME = "learn_mcp_step06_test";
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://postgres:test@127.0.0.1:55432/postgres";
// Test-only password for the connector role on the throwaway test database.
const CONNECTOR_TEST_PASSWORD = "connector-test-only";

export function testDatabaseUrl(): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${TEST_DB_NAME}`;
  return url.toString();
}

export function testConnectorUrl(): string {
  const url = new URL(testDatabaseUrl());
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
    throw new Error("The test Postgres is not running on 127.0.0.1:55432. Start Docker Desktop, then run: npm run test:db:start");
  }
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB_NAME} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${TEST_DB_NAME}`);
  } finally {
    await admin.end();
  }
  const client = new pg.Client({ connectionString: testDatabaseUrl() });
  await client.connect();
  try {
    await runMigrations(client);
    // Like `npm run neon:connector`, with a test-only password.
    await client.query(`ALTER ROLE stockroom_app WITH PASSWORD ${client.escapeLiteral(CONNECTOR_TEST_PASSWORD)}`);
  } finally {
    await client.end();
  }
}
