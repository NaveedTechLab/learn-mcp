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
      /** policies/<set>/*.md, read in Node by vitest.config.ts. */
      TEST_POLICIES: Record<string, Array<{ documentId: string; text: string }>>;
      /** evals/retrieval.json and evals/baseline.json. */
      TEST_RETRIEVAL_EVAL: import("../scripts/retrieval-score.ts").EvalSet;
      /** evals/tool-choice.json (step 17). */
      TEST_TOOL_CHOICE_EVAL: import("../scripts/evals-lib.ts").EvalSet;
      TEST_DASHBOARD_EVAL: import("../scripts/evals-lib.ts").EvalSet;
      TEST_RETRIEVAL_BASELINE: Record<string, { found_in_top3: number; abstention: number; threshold: number }>;
    }
  }
}
