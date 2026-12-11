import { readFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { testConnectorUrl, testDatabaseUrl } from "./test/test-db.ts";

// Runs the tests inside the Workers runtime (workerd), using our wrangler config.
// D1 starts empty in tests, so the Better Auth migrations are read here (in
// Node) and applied by test/apply-migrations.ts before the tests run.
// Neon is replaced by a real local Postgres the test run owns: test/test-db.ts
// recreates the database and applies db/migrations, once, before any test
// file runs. The HYPERDRIVE binding points at it as the connector role, the
// same way `npm run dev` points it at the dev branch. KV is Miniflare's local,
// empty namespace.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = testConnectorUrl();

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Never reach Cloudflare from tests, so CI needs no login or token.
      remoteBindings: false,
      miniflare: {
        hyperdrives: { HYPERDRIVE: testConnectorUrl() },
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
          // Test-only values: the tests call the Worker at https://example.com.
          BETTER_AUTH_URL: "https://example.com",
          BETTER_AUTH_SECRET: "test-only-secret-0123456789-abcdefghijklmnop",
          CONFIRM_STATE_KEY: "test-only-confirm-key-0123456789-abcdefghij",
          // A test-only webhook secret, so the tests can sign Stripe events.
          // No STRIPE_SECRET_KEY: tests never call Stripe's API.
          STRIPE_WEBHOOK_SECRET: "whsec_test_only_0123456789abcdef",
          // The tool-choice eval set, checked against tools/list (test/evals-set.test.ts).
          TEST_TOOL_CHOICE_EVAL: JSON.parse(readFileSync(path.join(import.meta.dirname, "evals", "tool-choice.json"), "utf8")),
          TEST_OWNER_DATABASE_URL: testDatabaseUrl(),
        },
      },
    })),
  ],
  test: {
    globalSetup: ["./test/test-db.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
    // The first request starts the Workers runtime, which can take over the
    // default 5 seconds on Windows.
    testTimeout: 30_000,
  },
});
