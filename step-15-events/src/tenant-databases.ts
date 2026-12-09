// ---------------------------------------------------------------------------
// Every tenant database this server knows, in ONE list, read by both the
// Worker (the tenant router's allow-list) and the Node scripts (migrations
// run across every database in it). Adding a dedicated database means: create
// it, add it here, add its Hyperdrive binding in wrangler.jsonc, run
// `npm run neon:migrate` (and :prod).
//
// No Cloudflare imports here, so the Node scripts can import it too.
// ---------------------------------------------------------------------------

export type Tier = "shared" | "dedicated";

export interface TenantDatabase {
  /** The Hyperdrive binding name in wrangler.jsonc. */
  binding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";
  /** The Postgres database name on the Neon branch. */
  database: string;
  tier: Tier;
}

export const TENANT_DATABASES: readonly TenantDatabase[] = [
  // The shared database: most companies, kept apart by row-level security.
  { binding: "HYPERDRIVE", database: "neondb", tier: "shared" },
  // A dedicated database for an enterprise company (the silo model).
  { binding: "HYPERDRIVE_ENTERPRISE", database: "stockroom_enterprise", tier: "dedicated" },
];

export type DatabaseBinding = TenantDatabase["binding"];

export const SHARED_BINDING: DatabaseBinding = "HYPERDRIVE";

/** True only for a binding on the allow-list above that is a dedicated database. */
export function isDedicatedBinding(name: string): name is DatabaseBinding {
  return TENANT_DATABASES.some((d) => d.binding === name && d.tier === "dedicated");
}

/** Where one company's business data lives. */
export interface Placement {
  tier: Tier;
  binding: DatabaseBinding;
}

export const SHARED_PLACEMENT: Placement = { tier: "shared", binding: SHARED_BINDING };

export class TenantPlacementError extends Error {}

/**
 * Validates a tenants row (or its absence) into a Placement. No row means the
 * shared tier. A row that names a binding outside the allow-list is refused,
 * never followed: failing closed beats connecting somewhere unknown.
 */
export function checkPlacement(row: { tier: string; db_binding: string } | undefined): Placement {
  if (!row) return SHARED_PLACEMENT;
  if (row.tier === "shared" && row.db_binding === SHARED_BINDING) return SHARED_PLACEMENT;
  if (row.tier === "dedicated" && isDedicatedBinding(row.db_binding)) return { tier: "dedicated", binding: row.db_binding };
  throw new TenantPlacementError(`This company's database placement is not valid (${row.tier} / ${row.db_binding}). Ask the operator to fix it.`);
}
