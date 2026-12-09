import type { JWTPayload } from "jose";
import type { Auth } from "./auth";
import { ORG_CLAIM, type Role } from "./auth-options";
import type { Placement } from "./db";
import type { Tier } from "./tenant-databases";

// ---------------------------------------------------------------------------
// The TENANT MODULE: who is calling, for which company, with which role, on
// which tier. Resolved ONCE per request (src/index.ts) and handed to every
// tool. Rules (AGENTS.md, Multi-tenancy; book lessons 18.10 and 18.12):
//   - the user and the company come only from the VERIFIED access token; no
//     tool, resource or prompt ever takes a user or company id as input;
//   - membership and role are read from D1 on EVERY request, never trusted
//     from the token, so a removal or demotion takes effect on the next call;
//   - the tier (shared or dedicated database) is read from the tenants table
//     on every request, so tools never decide it;
//   - every name the server stores or sends (KV keys, Durable Object names,
//     queue messages, Workflow runs, tasks, events) is built here from the
//     context, so it always carries the company.
// ---------------------------------------------------------------------------

export interface TenantContext {
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  /** Where this company's business data lives (the tenant router's input). */
  placement: Placement;
  /** The OAuth client (AI app) the token was issued to. */
  clientId: string;
  /** One id per request, for logs and for envelopes of background work. */
  requestId: string;
}

/** The part of the context that membership alone decides (no database). */
export type Membership = Pick<TenantContext, "orgId" | "userId" | "role" | "clientId">;

export type MembershipResult =
  | { ok: true; membership: Membership }
  | { ok: false; status: 401 | 403; message: string };

/** Better Auth stores several roles as "admin,member"; admin wins. */
export function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

/** Reads a user's CURRENT role in a company from D1, or null if not a member. */
export async function currentRole(auth: Auth, userId: string, orgId: string): Promise<Role | null> {
  const ctx = await auth.$context;
  const member = await ctx.adapter.findOne<{ role: string }>({
    model: "member",
    where: [
      { field: "userId", value: userId },
      { field: "organizationId", value: orgId },
    ],
  });
  return member ? toRole(member.role) : null;
}

/** Step 1 of resolving the tenant: the token's user and company, and a fresh membership check. */
export async function resolveMembership(auth: Auth, claims: JWTPayload): Promise<MembershipResult> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims[ORG_CLAIM] === "string" ? (claims[ORG_CLAIM] as string) : "";
  const clientId = typeof claims.azp === "string" ? claims.azp : "";
  if (!userId || !orgId) {
    return { ok: false, status: 401, message: "This token does not name a user and a company. Disconnect and connect the server again." };
  }
  const role = await currentRole(auth, userId, orgId);
  if (!role) {
    return { ok: false, status: 403, message: "You are no longer a member of the company this connection is for. Ask its admin, or reconnect and choose another company." };
  }
  return { ok: true, membership: { userId, orgId, role, clientId } };
}

/** Step 2: add the placement (read by the caller from the tenants table) and a request id. */
export function buildContext(membership: Membership, placement: Placement, requestId: string): TenantContext {
  return { ...membership, tier: placement.tier, placement, requestId };
}

// ---------------------------------------------------------------------------
// Tenant-scoped names. Every later step builds its names here.
// ---------------------------------------------------------------------------

// Ids and name parts may not contain the separator, so one company's name can
// never be made to look like another's (org:a:b vs org:a + b).
const SAFE_PART = /^[A-Za-z0-9_.-]{1,128}$/;

function safe(part: string, what: string): string {
  if (!SAFE_PART.test(part)) throw new Error(`Unsafe ${what} for a tenant-scoped name: ${JSON.stringify(part)}`);
  return part;
}

/** A Workers KV key that always starts with the company: org:<orgId>:<part>:<part>... */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
  return ["org", safe(ctx.orgId, "company id"), ...parts.map((p) => safe(p, "key part"))].join(":");
}

/**
 * A Durable Object name (step 11): org:<orgId>:user:<userId> for one person's
 * state, or org:<orgId> for company-wide state. From the verified context only.
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  const company = `org:${safe(ctx.orgId, "company id")}`;
  return scope === "company" ? company : `${company}:user:${safe(ctx.userId, "user id")}`;
}

/**
 * What every queue message, Workflow run, task and event carries (steps 12 to
 * 15). The handler re-checks it with recheckEnvelope() before touching data,
 * because the person may have been removed or demoted since.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function envelopeFor(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

export type EnvelopeCheck = { ok: true; role: Role } | { ok: false; reason: string };

/**
 * Re-checks an envelope against the CURRENT membership, right before a
 * consequential action. `lookupRole` reads D1 (currentRole); `needs` is the
 * role the action requires.
 */
export async function recheckEnvelope(
  envelope: TenantEnvelope,
  lookupRole: (userId: string, orgId: string) => Promise<Role | null>,
  needs: Role = "member",
): Promise<EnvelopeCheck> {
  if (!envelope.orgId || !envelope.userId) return { ok: false, reason: "The envelope does not name a company and a user." };
  const role = await lookupRole(envelope.userId, envelope.orgId);
  if (!role) return { ok: false, reason: "The user is no longer a member of the company." };
  if (needs === "admin" && role !== "admin") return { ok: false, reason: "The user is no longer an admin of the company." };
  return { ok: true, role };
}

/** One log line per event, company first (AGENTS.md: log fields start with the company). */
export function tenantLog(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId" | "tier">, event: string, fields: Record<string, string | number | boolean> = {}): void {
  console.log(JSON.stringify({ org_id: ctx.orgId, user_id: ctx.userId, request_id: ctx.requestId, tier: ctx.tier, event, ...fields }));
}
