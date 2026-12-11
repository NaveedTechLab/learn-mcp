import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listAudit } from "./audit";
import { CompanyActionError, type CompanyMember, type Invitation, type MyCompany } from "./companies";
import type { TenantClient, TenantOptions } from "./db";
import { type CompanySettings, type SettingsResult, settingsSchema } from "./settings";
import type { TenantContext } from "./tenant";
import { ADDS_DATA, CHANGES_DATA, DIRECTORY_DOWN, MANAGER_ONLY, READ_ONLY, RO, safely, type TextResult, toolError } from "./tool-helpers";

// ---------------------------------------------------------------------------
// Company tools (steps 4, 7 and 16): who is in the company, its settings and
// its audit log. None takes a company or user id: the company is the one
// this connection is for, from the verified token. Roles: a MANAGER is a
// company admin, STAFF are members; the role is read from D1 on every request.
// ---------------------------------------------------------------------------

export interface CompanyDeps {
  ctx: TenantContext;
  db: <T>(work: (client: TenantClient) => Promise<T>, options?: TenantOptions) => Promise<T>;
  writeAllowed: () => Promise<TextResult | null>;
  company: {
    listMembers: () => Promise<CompanyMember[]>;
    listMine: () => Promise<MyCompany[]>;
    invite: (email: string, role: "admin" | "member") => Promise<Invitation>;
    remove: (email: string) => Promise<{ email: string; name: string }>;
    getSettings: () => Promise<SettingsResult>;
    updateSettings: (changes: Partial<CompanySettings>) => Promise<CompanySettings>;
  };
}

const roleSchema = z.enum(["admin", "member"]);
const emailInput = z.string().trim().toLowerCase().email().max(254);

const settingsOutput = settingsSchema.extend({
  is_default: z.boolean().describe("True if the company has not saved its own settings yet."),
});

function settingsText(s: CompanySettings, isDefault: boolean): string {
  return `Currency ${s.currency}. Purchase orders of ${s.po_approval_threshold} ${s.currency} or more wait for a manager's approval; smaller ones are approved at once.${isDefault ? " (These are the defaults; a manager can change them.)" : ""}`;
}

export function registerCompanyTools(server: McpServer, { ctx, db, writeAllowed, company }: CompanyDeps): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the signed-in user belongs to, with their role in each (admin = manager, member = staff), and mark the one this connection is for. All other tools work only on that one company. To work in another company, the user disconnects this connector and connects again, choosing the other company; no tool can switch companies.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: roleSchema, current: z.boolean().describe("True for the company this connection is for.") })),
        how_to_switch: z.string(),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      let companies: MyCompany[];
      try {
        companies = await company.listMine();
      } catch {
        return toolError(DIRECTORY_DOWN);
      }
      const current = companies.find((c) => c.current);
      const lines = companies.map((c) => `- ${c.name} (${c.role === "admin" ? "manager" : "staff"})${c.current ? "  <- this connection" : ""}`);
      return {
        content: [{ type: "text", text: `You belong to ${companies.length} company(ies). This connection is for ${current?.name ?? "(unknown)"}.\n${lines.join("\n")}${companies.length > 1 ? "\nTo work in another company: disconnect this connector, connect again, and choose that company on the sign-in page." : ""}` }],
        structuredContent: { companies, how_to_switch: "Disconnect and reconnect, choosing the other company. No tool changes the company a connection is for." },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List my company's people",
      description:
        "List the people in the user's company with their roles: admin (a manager, who approves purchase orders and changes settings) or member (staff). Only managers may use this; for staff it returns a permission error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: roleSchema, joinedAt: z.string().describe("ISO 8601, UTC.") })),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      // The role check runs on the server on EVERY call: hiding a tool would
      // not be enough, since anyone who knows its name can still call it.
      if (ctx.role !== "admin") return MANAGER_ONLY("list the company's people");
      let members: CompanyMember[];
      try {
        members = await company.listMembers();
      } catch {
        return toolError(DIRECTORY_DOWN);
      }
      const lines = members.map((m) => `- ${m.name} <${m.email}> | ${m.role === "admin" ? "manager" : "staff"} | joined ${m.joinedAt.slice(0, 10)}`);
      return { content: [{ type: "text", text: `${members.length} people in your company:\n${lines.join("\n")}` }], structuredContent: { members } };
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to my company",
      description:
        "Invite a person, by email address, to join the user's company as staff (member) or a manager (admin). Only managers may do this. The server sends no email: the result has a link the manager gives to the person, who signs in with that SAME email address and accepts.",
      inputSchema: z.object({
        email: emailInput.describe("The email address of the person to invite."),
        role: roleSchema.default("member").describe("member (staff, the default) or admin (manager)."),
      }),
      outputSchema: z.object({ email: z.string(), role: roleSchema, expires_at: z.string(), accept_url: z.string(), already_pending: z.boolean() }),
      annotations: ADDS_DATA,
    },
    async ({ email, role }) => {
      const limited = await writeAllowed();
      if (limited) return limited;
      if (ctx.role !== "admin") return MANAGER_ONLY("invite people to the company");
      try {
        const invitation = await company.invite(email, role);
        return {
          content: [{ type: "text", text: `${invitation.alreadyPending ? "An invitation was already open" : "Invited"} ${invitation.email} as ${invitation.role}, open until ${invitation.expiresAt.slice(0, 10)}. Give them this link; they must sign in with ${invitation.email} to accept:\n${invitation.acceptUrl}` }],
          structuredContent: { email: invitation.email, role: invitation.role, expires_at: invitation.expiresAt, accept_url: invitation.acceptUrl, already_pending: invitation.alreadyPending },
        };
      } catch (error) {
        if (error instanceof CompanyActionError) return toolError(error.message);
        return toolError(DIRECTORY_DOWN);
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from my company",
      description:
        "Remove a person from the user's company, by email address. Only managers may do this, and a manager can't remove themself. The person loses access on their very next request. The user is asked to confirm first.",
      inputSchema: z.object({ email: emailInput.describe("The email address of the person to remove, as list_company_members shows it.") }),
      outputSchema: z.object({ removed: z.string() }),
      annotations: { ...CHANGES_DATA, idempotentHint: false },
    },
    async ({ email }) => {
      const limited = await writeAllowed();
      if (limited) return limited;
      if (ctx.role !== "admin") return MANAGER_ONLY("remove people from the company");
      try {
        const removed = await company.remove(email);
        return { content: [{ type: "text", text: `Removed ${removed.name} <${removed.email}> from this company. Their next request will be refused.` }], structuredContent: { removed: removed.email } };
      } catch (error) {
        if (error instanceof CompanyActionError) return toolError(error.message);
        return toolError(DIRECTORY_DOWN);
      }
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Show my company's settings",
      description: "Show the company's settings: its currency, and the purchase-order total from which an order needs a manager's approval.",
      inputSchema: z.object({}),
      outputSchema: settingsOutput,
      annotations: READ_ONLY,
    },
    async () =>
      safely(
        () => company.getSettings(),
        (result) => ({ content: [{ type: "text", text: settingsText(result.settings, result.isDefault) }], structuredContent: { ...result.settings, is_default: result.isDefault } }),
      ),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Change my company's settings",
      description:
        "Change the company's currency and/or the purchase-order approval threshold. Only managers may do this. Settings not given stay as they are. The user is asked to confirm the new values first.",
      inputSchema: z.object({
        currency: settingsSchema.shape.currency.optional(),
        po_approval_threshold: settingsSchema.shape.po_approval_threshold.optional(),
      }),
      outputSchema: settingsOutput,
      annotations: CHANGES_DATA,
    },
    async (changes) => {
      const limited = await writeAllowed();
      if (limited) return limited;
      if (ctx.role !== "admin") return MANAGER_ONLY("change the company's settings");
      const given = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)) as Partial<CompanySettings>;
      if (Object.keys(given).length === 0) return toolError("Give at least one setting to change: currency or po_approval_threshold. Nothing was changed.");
      return safely(
        () => company.updateSettings(given),
        (settings) => ({ content: [{ type: "text", text: `Saved. ${settingsText(settings, false)}` }], structuredContent: { ...settings, is_default: false } }),
      );
    },
  );

  server.registerTool(
    "list_audit_log",
    {
      title: "Show who did what (audit log)",
      description:
        "Show this company's audit log, newest first: for each tool call, when, which user (by id, and whether it was you), which AI app, the tool, and how it ended. It never shows arguments, results or personal data. Only managers may read it. Use it when a manager asks who approved, cancelled or changed something.",
      inputSchema: z.object({
        tool: z.string().regex(/^[a-z0-9_]{1,64}$/, "A tool name, like approve_purchase_order.").optional().describe("Only calls of this tool. Leave out for all tools."),
        limit: z.number().int().min(1).max(50).default(20).describe("At most this many records (1 to 50, default 20)."),
      }),
      outputSchema: z.object({
        entries: z.array(
          z.object({
            at: z.string(),
            user_id: z.string(),
            by_you: z.boolean(),
            client_id: z.string(),
            tool: z.string(),
            outcome: z.enum(["ok", "error", "confirmation_requested", "confirmation_declined", "confirmation_refused", "limit_reached"]),
            duration_ms: z.number().int(),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async ({ tool, limit }) => {
      if (ctx.role !== "admin") return MANAGER_ONLY("read the audit log");
      return safely(
        () => db((client) => listAudit(client, ctx.orgId, ctx.userId, { tool: tool ?? null, limit }), RO),
        (entries) => {
          const lines = entries.map((e) => `- ${e.at} ${e.tool}: ${e.outcome} (${e.duration_ms} ms) by ${e.by_you ? "you" : `user ${e.user_id}`}`);
          return { content: [{ type: "text", text: entries.length ? `${entries.length} audit record(s), newest first:\n${lines.join("\n")}` : "No audit records match yet." }], structuredContent: { entries } };
        },
      );
    },
  );
}
