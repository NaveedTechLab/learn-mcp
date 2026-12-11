import { readFileSync } from "node:fs";
import path from "node:path";
import { readAllPolicySets } from "./scripts/policy-sets.ts";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { TEST_DEDICATED_DB_NAME, testConnectorUrl, testDatabaseUrl } from "./test/test-db.ts";

// Runs the tests inside the Workers runtime (workerd), using our wrangler config.
// D1 starts empty in tests, so the Better Auth migrations are read here (in
// Node) and applied by test/apply-migrations.ts before the tests run.
// Neon is replaced by a real local Postgres the test run owns: test/test-db.ts
// recreates TWO databases (shared and dedicated) and applies db/migrations to
// both, once, before any test file runs. Each Hyperdrive binding points at its
// database as the connector role, the same way `npm run dev` points them at
// the step-20-dev branch. KV is Miniflare's local, empty namespace.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = testConnectorUrl();
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = testConnectorUrl(TEST_DEDICATED_DB_NAME);

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Never reach Cloudflare from tests: the AI binding stays local (and
      // unused, since EMBEDDER is "test"), so CI needs no login or token.
      remoteBindings: false,
      miniflare: {
        hyperdrives: {
          HYPERDRIVE: testConnectorUrl(),
          HYPERDRIVE_ENTERPRISE: testConnectorUrl(TEST_DEDICATED_DB_NAME),
        },
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
          // Test-only values: the tests call the Worker at https://example.com.
          BETTER_AUTH_URL: "https://example.com",
          BETTER_AUTH_SECRET: "test-only-secret-0123456789-abcdefghijklmnop",
          CONFIRM_STATE_KEY: "test-only-confirm-key-0123456789-abcdefghij",
          // Step 20: a test-only webhook secret, so the tests can sign Stripe
          // events. No STRIPE_SECRET_KEY: tests never call Stripe's API.
          STRIPE_WEBHOOK_SECRET: "whsec_test_only_0123456789abcdef",
          // The deterministic test embedder (src/embeddings.ts): no network, no login.
          EMBEDDER: "test",
          // The sample policies and the question set, read here in Node because
          // the tests run in workerd and can't read project files.
          TEST_POLICIES: JSON.parse(JSON.stringify(readAllPolicySets())),
          TEST_RETRIEVAL_EVAL: JSON.parse(readFileSync(path.join(import.meta.dirname, "evals", "retrieval.json"), "utf8")),
          TEST_RETRIEVAL_BASELINE: JSON.parse(readFileSync(path.join(import.meta.dirname, "evals", "baseline.json"), "utf8")),
          // Step 17: the tool-choice eval set, checked against tools/list (test/evals-set.test.ts).
          TEST_TOOL_CHOICE_EVAL: JSON.parse(readFileSync(path.join(import.meta.dirname, "evals", "tool-choice.json"), "utf8")),
          TEST_DASHBOARD_EVAL: JSON.parse(readFileSync(path.join(import.meta.dirname, "evals", "dashboard-intents.json"), "utf8")),
          TEST_OWNER_DATABASE_URL: testDatabaseUrl(),
          TEST_OWNER_DEDICATED_DATABASE_URL: testDatabaseUrl(TEST_DEDICATED_DB_NAME),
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
