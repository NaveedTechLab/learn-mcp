import pg from "pg";

// ---------------------------------------------------------------------------
// The one place the Worker talks to Neon.
//
// One connection per use, closed afterwards. A Worker must not keep a
// connection (or any data) in memory between requests: the next request may
// land on another copy of the Worker, and an idle socket may be cut off.
// Step 6 puts Hyperdrive in front, which keeps a pool of warm connections
// for us, so this stays simple.
//
// DATABASE_URL is a Wrangler secret in production and comes from .dev.vars
// locally. It never appears in code, logs or tool results.
// ---------------------------------------------------------------------------

export class DatabaseUnavailableError extends Error {}

export async function withDb<T>(databaseUrl: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: databaseUrl });
  // Without a listener, a dropped connection becomes an unhandled 'error'
  // event and fails the whole request. With it, the error is logged and the
  // query that was waiting fails normally, so the tool can answer clearly.
  client.on("error", (error) => console.error("postgres connection error:", error.message));
  try {
    await client.connect();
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
