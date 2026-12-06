// The test database. The test run OWNS it: every run drops it, creates it
// again and applies db/migrations, so tests hit real Postgres with the real
// schema (a mock could never catch a wrong SQL statement).
//
// By default it lives in the Docker container started by `npm run test:db:start`
// (postgres:17 on 127.0.0.1:55432). Set TEST_DATABASE_ADMIN_URL to use another
// Postgres you own; only the database named below is ever dropped.
import pg from "pg";
import { runMigrations } from "../scripts/migrations.ts";

export const TEST_DB_NAME = "learn_mcp_step05_test";
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://postgres:test@127.0.0.1:55432/postgres";

export function testDatabaseUrl(): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${TEST_DB_NAME}`;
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
  } finally {
    await client.end();
  }
}
