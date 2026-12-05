import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime (workerd), using our wrangler config.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  // The first request starts the Workers runtime, which can take over the
  // default 5 seconds on Windows (more so while `wrangler dev` also runs).
  test: { testTimeout: 20_000 },
});
