// Bindings that exist only in tests (set in vitest.config.ts).
import type { D1Migration } from "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      /** The test database as its superuser (bypasses row-level security). Set-up and the query check only. */
      TEST_OWNER_DATABASE_URL: string;
      /** The dedicated (enterprise) test database as its superuser. Set-up and checks only. */
      TEST_OWNER_DEDICATED_DATABASE_URL: string;
    }
  }
}
