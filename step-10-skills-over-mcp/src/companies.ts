import type { Auth } from "./auth";
import type { Role } from "./auth-options";
import { type TenantContext, toRole } from "./tenant";

// ---------------------------------------------------------------------------
// A company's life (book lesson 18.14): its members, invitations and removals.
//
// These run for the CONNECTOR's OAuth token, not a signed-in browser session,
// so Better Auth's organization endpoints (which expect a session cookie)
// can't be called. Instead they write through Better Auth's database adapter,
// always inside the caller's own company (ctx.orgId from the verified token),
// and the TOOLS check the caller's admin role first (src/tools.ts).
//
// The invitee accepts on a signed-in page of this server (/accept-invitation),
// which calls Better Auth's own accept endpoint with their browser session.
// ---------------------------------------------------------------------------

/** How long an invitation stays open. */
const INVITATION_DAYS = 7;

export interface CompanyMember {
  name: string;
  email: string;
  role: Role;
  joinedAt: string;
}

export interface MyCompany {
  name: string;
  role: Role;
  current: boolean;
}

export class CompanyActionError extends Error {}

/** Lists the members of the caller's own company (never another company's). */
export async function listCompanyMembers(auth: Auth, ctx: TenantContext): Promise<CompanyMember[]> {
  const db = (await auth.$context).adapter;
  const members = await db.findMany<{ userId: string; role: string; createdAt: Date | string }>({
    model: "member",
    where: [{ field: "organizationId", value: ctx.orgId }],
    sortBy: { field: "createdAt", direction: "asc" },
    limit: 200,
  });
  if (members.length === 0) return [];
  const users = await db.findMany<{ id: string; name: string; email: string }>({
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

/**
 * The companies the CALLER belongs to, marking the one this connection is
 * for. Only names and roles: no ids, because no tool takes a company id.
 */
export async function listMyCompanies(auth: Auth, ctx: TenantContext): Promise<MyCompany[]> {
  const db = (await auth.$context).adapter;
  const memberships = await db.findMany<{ organizationId: string; role: string }>({
    model: "member",
    where: [{ field: "userId", value: ctx.userId }],
    sortBy: { field: "createdAt", direction: "asc" },
    limit: 100,
  });
  if (memberships.length === 0) return [];
  const orgs = await db.findMany<{ id: string; name: string }>({
    model: "organization",
    where: [{ field: "id", operator: "in", value: memberships.map((m) => m.organizationId) }],
    limit: 100,
  });
  const names = new Map(orgs.map((o) => [o.id, o.name]));
  return memberships.map((m) => ({
    name: names.get(m.organizationId) ?? "(unknown company)",
    role: toRole(m.role),
    current: m.organizationId === ctx.orgId,
  }));
}

async function findUserByEmail(auth: Auth, email: string) {
  const db = (await auth.$context).adapter;
  return db.findOne<{ id: string; name: string; email: string }>({ model: "user", where: [{ field: "email", value: email }] });
}

export interface Invitation {
  email: string;
  role: Role;
  expiresAt: string;
  /** The page the invitee opens, signed in with this email, to join. */
  acceptUrl: string;
  alreadyPending: boolean;
}

/** Invites an email address into the caller's company. The caller must be an admin (checked by the tool). */
export async function inviteMember(auth: Auth, ctx: TenantContext, baseUrl: string, rawEmail: string, role: Role): Promise<Invitation> {
  const email = rawEmail.trim().toLowerCase();
  const db = (await auth.$context).adapter;

  const user = await findUserByEmail(auth, email);
  if (user) {
    const existing = await db.findOne<{ id: string }>({
      model: "member",
      where: [
        { field: "userId", value: user.id },
        { field: "organizationId", value: ctx.orgId },
      ],
    });
    if (existing) throw new CompanyActionError(`${email} is already a member of this company. Nothing was changed.`);
  }

  const now = new Date();
  const pending = (
    await db.findMany<{ id: string; role: string | null; expiresAt: Date | string }>({
      model: "invitation",
      where: [
        { field: "organizationId", value: ctx.orgId },
        { field: "email", value: email },
        { field: "status", value: "pending" },
      ],
      limit: 10,
    })
  ).find((i) => new Date(i.expiresAt) > now);
  if (pending) {
    return { email, role: toRole(pending.role ?? "member"), expiresAt: new Date(pending.expiresAt).toISOString(), acceptUrl: acceptUrl(baseUrl, pending.id), alreadyPending: true };
  }

  const expiresAt = new Date(now.getTime() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  const created = await db.create<Record<string, unknown>, { id: string }>({
    model: "invitation",
    data: { organizationId: ctx.orgId, email, role, status: "pending", expiresAt, createdAt: now, inviterId: ctx.userId },
  });
  return { email, role, expiresAt: expiresAt.toISOString(), acceptUrl: acceptUrl(baseUrl, created.id), alreadyPending: false };
}

function acceptUrl(baseUrl: string, invitationId: string): string {
  const url = new URL("/accept-invitation", baseUrl);
  url.searchParams.set("id", invitationId);
  return url.toString();
}

/**
 * Removes a member from the caller's company. The caller must be an admin
 * (checked by the tool). Their next call with a token for this company is
 * refused, because membership is re-checked on every request.
 */
export async function removeMember(auth: Auth, ctx: TenantContext, rawEmail: string): Promise<{ email: string; name: string }> {
  const email = rawEmail.trim().toLowerCase();
  const db = (await auth.$context).adapter;
  const user = await findUserByEmail(auth, email);
  // The same answer whether the person does not exist or is in another
  // company: the reply must not reveal who uses this server.
  const notMember = new CompanyActionError(`${email} is not a member of this company. Check the address with list_company_members.`);
  if (!user) throw notMember;
  if (user.id === ctx.userId) {
    throw new CompanyActionError("You can't remove yourself. Ask another admin of this company to remove you.");
  }
  const member = await db.findOne<{ id: string }>({
    model: "member",
    where: [
      { field: "userId", value: user.id },
      { field: "organizationId", value: ctx.orgId },
    ],
  });
  if (!member) throw notMember;
  await db.delete({ model: "member", where: [{ field: "id", value: member.id }] });
  // Close their open invitations to this company, so an old link can't bring them back.
  await db.updateMany({
    model: "invitation",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "email", value: email },
      { field: "status", value: "pending" },
    ],
    update: { status: "canceled" },
  });
  return { email, name: user.name };
}
