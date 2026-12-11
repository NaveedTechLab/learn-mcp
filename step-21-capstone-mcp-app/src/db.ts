import pg from "pg";
import { checkPlacement, type DatabaseBinding, type Placement, SHARED_PLACEMENT, TenantPlacementError } from "./tenant-databases";
import { withSpan } from "./telemetry";

// ---------------------------------------------------------------------------
// The one place the Worker talks to Neon, and the TENANT ROUTER.
//
// A company's data lives either in the SHARED database (most companies, kept
// apart by row-level security) or in its own DEDICATED database (an
// enterprise company). The tenants table in the shared database says which;
// placementFor() reads it, and connectionFor() turns the answer into a
// Hyperdrive connection string. Tools never see either: they get a
// ctx.db(work) function that already points at the right database and has
// the company set (src/index.ts). So no tool code knows which tier it uses.
//
// The Worker connects through Hyperdrive (one config per database), which
// keeps a pool of warm connections next to the database. Opening a
// connection to Hyperdrive is cheap, so we still open one per tool call and
// close it afterwards: a Worker must not keep a connection (or any data) in
// memory between requests.
//
// forTenant() is the ONLY function that runs business queries. It opens a
// transaction, sets the company for that transaction alone, runs the tool's
// queries and commits. Row-level security (db/migrations/007) reads the
// company back with current_setting('app.tenant_id', true).
// ---------------------------------------------------------------------------

export class DatabaseUnavailableError extends Error {}

/** What a tool's queries get: a client already inside its company's transaction. */
export type TenantClient = Pick<pg.Client, "query">;

export interface TenantOptions {
  /** BEGIN READ ONLY: Postgres itself refuses any write in this transaction. */
  readOnly?: boolean;
}

/** Opens one connection, hands it to `work`, and always closes it. */
async function withConnection<T>(connectionString: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString });
  // Without a listener, a dropped connection becomes an unhandled 'error'
  // event and fails the whole request. With it, the waiting query fails
  // normally and the tool can answer clearly.
  client.on("error", (error) => console.error("postgres connection error:", error.message));
  try {
    // Step 17: its own span, because Cloudflare does not trace a Hyperdrive
    // (TCP) connection by itself. A slow connect (a sleeping Neon branch, a
    // cold pool) shows up here, apart from the queries.
    await withSpan("db.connect", { "db.system.name": "postgresql" }, () => client.connect());
  } catch (error) {
    console.error("postgres connect failed:", (error as Error).message);
    throw new DatabaseUnavailableError("The sales database could not be reached.");
  }
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Runs `work` for ONE company, in ONE transaction.
 *
 * orgId must come from the verified token (src/tenant.ts), never from tool
 * input. It travels as a parameter ($1), never pasted into SQL. The third
 * argument of set_config, `true`, makes the setting local to this
 * transaction: when it commits or rolls back, the setting is gone, so the
 * pooled connection Hyperdrive hands to the next request carries no company
 * (book lesson 19.9).
 */
export async function forTenant<T>(
  connectionString: string,
  orgId: string,
  work: (client: TenantClient) => Promise<T>,
  options: TenantOptions = {},
): Promise<T> {
  if (!orgId) throw new Error("forTenant needs the caller's company.");
  // Step 17: one span per transaction, a child of the tool call's span. The
  // company id is an opaque id, not personal data; never the SQL or its values.
  const attributes = { "db.system.name": "postgresql", "db.transaction.read_only": options.readOnly === true, "tenant.org_id": orgId };
  return withSpan("db.transaction", attributes, () => withConnection(connectionString, async (client) => {
    await client.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }));
}

// ---------------------------------------------------------------------------
// The tenant router
// ---------------------------------------------------------------------------

export { checkPlacement, type Placement, SHARED_PLACEMENT, TenantPlacementError };

/** The Hyperdrive bindings the router may choose from (wrangler.jsonc). */
export type DatabaseBindings = Record<DatabaseBinding, Hyperdrive>;

/**
 * Reads a company's placement from the SHARED database's tenants table, as
 * that company (row-level security lets it see only its own row), and checks
 * it with checkPlacement (src/tenant-databases.ts).
 */
export async function placementFor(sharedConnectionString: string, orgId: string): Promise<Placement> {
  const row = await forTenant(
    sharedConnectionString,
    orgId,
    async (client) => (await client.query<{ tier: string; db_binding: string }>("SELECT tier, db_binding FROM tenants WHERE org_id = $1", [orgId])).rows[0],
    { readOnly: true },
  );
  return checkPlacement(row);
}

/** Turns a placement into the connection string of THAT database's Hyperdrive config. */
export function connectionFor(bindings: DatabaseBindings, placement: Placement): string {
  const hyperdrive = bindings[placement.binding];
  if (!hyperdrive) throw new TenantPlacementError(`No Hyperdrive binding named ${placement.binding}.`);
  return hyperdrive.connectionString;
}

/**
 * Step 20: the Stripe webhook's ONE narrow lookup. A webhook has no signed-in
 * user, so forced row-level security hides every company's billing rows. This
 * asks the SHARED database which company ONE Stripe id (a Checkout session or
 * a subscription) was recorded against, through billing_company_for_ref()
 * (migration 018), which returns that company id and nothing else. The caller
 * then sets that company with forTenant before it changes anything.
 */
export async function billingCompanyForRef(sharedConnectionString: string, ref: string): Promise<string | null> {
  return withConnection(sharedConnectionString, async (client) => {
    const { rows } = await client.query<{ org_id: string | null }>("SELECT billing_company_for_ref($1) AS org_id", [ref]);
    return rows[0]?.org_id ?? null;
  });
}
