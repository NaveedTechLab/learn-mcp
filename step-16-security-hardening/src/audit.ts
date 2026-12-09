import type { TenantClient } from "./db";
import type { AuditEntry } from "./guard";
import type { TenantContext } from "./tenant";

// Step 16: the audit log (db/migrations/017_audit_log.sql). Written by the
// tool guard after every tools/call, read by list_audit_log (admins only).
// Ids, tool name, outcome and duration only: never arguments, results,
// tokens or personal data.

export const RECORD_AUDIT_SQL = `INSERT INTO audit_log (org_id, user_id, client_id, request_id, tool, outcome, duration_ms)
VALUES ($1, $2, $3, $4, $5, $6, $7)`;

export async function recordAudit(client: TenantClient, ctx: Pick<TenantContext, "orgId" | "userId" | "clientId" | "requestId">, entry: AuditEntry): Promise<void> {
  await client.query(RECORD_AUDIT_SQL, [ctx.orgId, ctx.userId, ctx.clientId.slice(0, 512), ctx.requestId, entry.tool, entry.outcome, Math.max(0, Math.round(entry.durationMs))]);
}

export interface AuditRow {
  at: string;
  user_id: string;
  by_you: boolean;
  client_id: string;
  tool: string;
  outcome: AuditEntry["outcome"];
  duration_ms: number;
}

export async function listAudit(client: TenantClient, orgId: string, userId: string, options: { tool: string | null; limit: number }): Promise<AuditRow[]> {
  const { rows } = await client.query<AuditRow>(
    `SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, user_id, user_id = $2 AS by_you, client_id, tool, outcome, duration_ms
       FROM audit_log
      WHERE org_id = $1 AND ($3::text IS NULL OR tool = $3)
      ORDER BY at DESC, id DESC
      LIMIT $4`,
    [orgId, userId, options.tool, options.limit],
  );
  return rows;
}
