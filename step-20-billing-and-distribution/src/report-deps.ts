import { getAuth } from "./auth";
import { consumerDeps, planStopFor } from "./import-deps";
import type { ReportDeps } from "./report-workflow";
import { currentRole } from "./tenant";

// ---------------------------------------------------------------------------
// The report Workflow's dependencies (step 13). Like a queue message, a
// Workflow run has no token: it resolves the tenant from its ENVELOPE and
// re-checks the people in D1 right before each consequential write.
// A separate module, for the same reason as import-deps.ts: a non-class named
// export from src/index.ts would be taken for a Worker entrypoint.
// ---------------------------------------------------------------------------

export const reportDeps: ReportDeps = {
  roleOf: (userId, orgId) => currentRole(getAuth(), userId, orgId),
  // The same tenant router the tools and the queue consumer use.
  dbFor: consumerDeps.dbFor,
  // Step 20: a cancellation or downgrade after the run started stops it.
  planStop: planStopFor,
  log: (envelope, event, fields = {}) => consumerDeps.log?.(envelope, event, fields),
};
