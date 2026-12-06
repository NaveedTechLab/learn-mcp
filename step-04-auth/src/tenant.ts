import type { JWTPayload } from "jose";
import type { Auth } from "./auth";
import { ORG_CLAIM, type Role } from "./auth-options";

// ---------------------------------------------------------------------------
// Who is calling, and for which company. Resolved ONCE per request, here, and
// handed to the tools. Rules (AGENTS.md, Multi-tenancy):
//   - the user and the company come only from the VERIFIED access token;
//     no tool, resource or prompt ever takes a user or company id as input;
//   - the role is looked up in D1 on every request, never trusted from the
//     token, so removing or demoting someone takes effect on their next call;
//   - storage keys start with the company: org:<orgId>:user:<userId>:...
// ---------------------------------------------------------------------------

export interface Caller {
  userId: string;
  orgId: string;
  role: Role;
  /** The OAuth client (AI app) the token was issued to. */
  clientId: string;
}

export type CallerResult =
  | { ok: true; caller: Caller }
  | { ok: false; status: 401 | 403; message: string };

/** Better Auth stores several roles as "admin,member"; admin wins. */
function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

export async function resolveCaller(auth: Auth, claims: JWTPayload): Promise<CallerResult> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims[ORG_CLAIM] === "string" ? (claims[ORG_CLAIM] as string) : "";
  const clientId = typeof claims.azp === "string" ? claims.azp : "";
  if (!userId || !orgId) {
    return { ok: false, status: 401, message: "This token does not name a user and a company. Disconnect and connect the server again." };
  }

  // Membership and role, fresh from D1 on every request.
  const ctx = await auth.$context;
  const member = await ctx.adapter.findOne<{ role: string }>({
    model: "member",
    where: [
      { field: "userId", value: userId },
      { field: "organizationId", value: orgId },
    ],
  });
  if (!member) {
    return { ok: false, status: 403, message: "You are no longer a member of the company this connection is for. Ask its admin, or reconnect and choose another company." };
  }
  return { ok: true, caller: { userId, orgId, role: toRole(member.role), clientId } };
}

/** The KV prefix for one user's notes inside one company. */
export function noteKeyPrefix(caller: Caller): string {
  return `org:${caller.orgId}:user:${caller.userId}:note:`;
}

export interface CompanyMember {
  name: string;
  email: string;
  role: Role;
  joinedAt: string;
}

/** Lists the members of the caller's own company (never another company's). */
export async function listCompanyMembers(auth: Auth, caller: Caller): Promise<CompanyMember[]> {
  const ctx = await auth.$context;
  const members = await ctx.adapter.findMany<{ userId: string; role: string; createdAt: Date | string }>({
    model: "member",
    where: [{ field: "organizationId", value: caller.orgId }],
    sortBy: { field: "createdAt", direction: "asc" },
    limit: 200,
  });
  if (members.length === 0) return [];
  const users = await ctx.adapter.findMany<{ id: string; name: string; email: string }>({
    model: "user",
    where: [{ field: "id", operator: "in", value: members.map((m) => m.userId) }],
    limit: 200,
  });
  const byId = new Map(users.map((u) => [u.id, u]));
  return members.map((m) => ({
    name: byId.get(m.userId)?.name ?? "(unknown)",
    email: byId.get(m.userId)?.email ?? "(unknown)",
    role: toRole(m.role),
    joinedAt: new Date(m.createdAt).toISOString(),
  }));
}
