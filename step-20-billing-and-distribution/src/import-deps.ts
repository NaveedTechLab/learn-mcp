import { env } from "cloudflare:workers";
import { getAuth } from "./auth";
import { connectionFor, forTenant, placementFor } from "./db";
import type { ConsumerDeps, TenantDb } from "./imports";
import { currentRole, recheckEnvelope, type TenantEnvelope } from "./tenant";
import { companyPlan, planStopReason } from "./billing";

// ---------------------------------------------------------------------------
// The queue consumer's dependencies (step 12). A queue message has no token,
// so the consumer resolves the tenant from the message's ENVELOPE, and checks
// it again against D1 right before writing (AGENTS.md: authority at run time).
// ---------------------------------------------------------------------------

/** One log line per event for background work, company first. */
function envelopeLog(envelope: TenantEnvelope, event: string, fields: Record<string, string | number | boolean> = {}): void {
  console.log(JSON.stringify({ org_id: envelope.orgId, user_id: envelope.userId, request_id: envelope.requestId, event, ...fields }));
}

/**
 * Step 20: why the company's plan no longer allows work started at
 * `startedAt` (cancelled or downgraded since), or null. Billing lives in the
 * SHARED database for every company (migration 018).
 */
export async function planStopFor(orgId: string, startedAt: number): Promise<string | null> {
  const plan = await forTenant(env.HYPERDRIVE.connectionString, orgId, (client) => companyPlan(client, orgId), { readOnly: true });
  return planStopReason(plan, startedAt);
}

export const consumerDeps: ConsumerDeps = {
  // Importing orders is for admins: a removed OR demoted starter stops the import.
  // Step 20: so does a plan cancelled or downgraded after the import was queued.
  recheck: async (envelope, startedAt) => {
    const check = await recheckEnvelope(envelope, (userId, orgId) => currentRole(getAuth(), userId, orgId), "admin");
    if (!check.ok || startedAt === undefined) return check;
    const stop = await planStopFor(envelope.orgId, startedAt);
    return stop ? { ok: false, reason: stop } : check;
  },
  // The same tenant router the tools use: the company's placement from the
  // shared tenants table, then its own Hyperdrive config, then forTenant.
  dbFor: async (orgId) => {
    const connection = connectionFor(env, await placementFor(env.HYPERDRIVE.connectionString, orgId));
    const run: TenantDb = (work, options) => forTenant(connection, orgId, work, options);
    return run;
  },
  log: envelopeLog,
};
