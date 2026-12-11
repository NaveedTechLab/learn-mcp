// Shared by the owner scripts: read a company's placement from the SHARED
// database's tenants table, the same rule the Worker's tenant router uses.
import type pg from "pg";
import { checkPlacement, type Placement, TENANT_DATABASES } from "../src/tenant-databases.ts";

/** Reads the placement as that company (row-level security is forced, even for the owner). */
export async function readPlacement(shared: pg.Client, orgId: string): Promise<Placement> {
  await shared.query("BEGIN READ ONLY");
  try {
    await shared.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const row = (await shared.query<{ tier: string; db_binding: string }>("SELECT tier, db_binding FROM tenants WHERE org_id = $1", [orgId])).rows[0];
    return checkPlacement(row);
  } finally {
    await shared.query("COMMIT");
  }
}

/** The database name behind a placement's binding. */
export function databaseOf(placement: Placement): string {
  const found = TENANT_DATABASES.find((d) => d.binding === placement.binding);
  if (!found) throw new Error(`No tenant database for binding ${placement.binding}.`);
  return found.database;
}
