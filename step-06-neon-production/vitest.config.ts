import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { testConnectorUrl, testDatabaseUrl } from "./test/test-db.ts";

// Runs the tests inside the Workers runtime (workerd), using our wrangler config.
// D1 starts empty in tests, so the Better Auth migrations are read here (in
// Node) and applied by test/apply-migrations.ts before the tests run.
// Neon is replaced by a real local Postgres the test run owns: test/test-db.ts
// recreates it and applies db/migrations once, before any test file runs.
// The HYPERDRIVE binding points at that database as the connector role, the
// same way `npm run dev` points it at the step-06-dev branch.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = testConnectorUrl();

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        hyperdrives: { HYPERDRIVE: testConnectorUrl() },
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
          // Test-only values: the tests call the Worker at https://example.com.
          BETTER_AUTH_URL: "https://example.com",
          BETTER_AUTH_SECRET: "test-only-secret-0123456789-abcdefghijklmnop",
          TEST_OWNER_DATABASE_URL: testDatabaseUrl(),
        },
      },
    })),
  ],
  test: {
    globalSetup: ["./test/test-db.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
    // The first request starts the Workers runtime, which can take over the
    // default 5 seconds on Windows (more so while `wrangler dev` also runs).
    testTimeout: 30_000,
  },
});
