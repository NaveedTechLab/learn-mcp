import { env } from "cloudflare:workers";
import { getAuth } from "./auth";
import { connectionFor, forTenant, placementFor } from "./db";
import type { ConsumerDeps, TenantDb } from "./imports";
import { currentRole, recheckEnvelope, type TenantEnvelope } from "./tenant";

// ---------------------------------------------------------------------------
// The queue consumer's dependencies (step 12). A queue message has no token,
// so the consumer resolves the tenant from the message's ENVELOPE, and checks
// it again against D1 right before writing (AGENTS.md: authority at run time).
// ---------------------------------------------------------------------------

/** One log line per event for background work, company first. */
function envelopeLog(envelope: TenantEnvelope, event: string, fields: Record<string, string | number | boolean> = {}): void {
  console.log(JSON.stringify({ org_id: envelope.orgId, user_id: envelope.userId, request_id: envelope.requestId, event, ...fields }));
}

export const consumerDeps: ConsumerDeps = {
  // Importing orders is for admins: a removed OR demoted starter stops the import.
  recheck: (envelope) => recheckEnvelope(envelope, (userId, orgId) => currentRole(getAuth(), userId, orgId), "admin"),
  // The same tenant router the tools use: the company's placement from the
  // shared tenants table, then its own Hyperdrive config, then forTenant.
  dbFor: async (orgId) => {
    const connection = connectionFor(env, await placementFor(env.HYPERDRIVE.connectionString, orgId));
    const run: TenantDb = (work, options) => forTenant(connection, orgId, work, options);
    return run;
  },
  log: envelopeLog,
};
