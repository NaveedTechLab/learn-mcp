import { env, exports } from "cloudflare:workers";
import pg from "pg";
import { expect } from "vitest";
import { testEmbedder } from "../src/embeddings";
import { splitDocument } from "../src/policies";
import { embedPassages, productsToEmbed, replaceDocument, saveProductVectors } from "../src/retrieval";

// Test helpers that act like an MCP client: register, send the user through
// sign-in and consent, swap the code for a token, then call /mcp with it.
// Everything goes through the Worker's own fetch handler, as a client would.

export const BASE = "https://example.com";
const REDIRECT_URI = "http://localhost:6274/oauth/callback";
const PROTOCOL_VERSION = "2026-07-28";

const fetchWorker = (input: string, init?: RequestInit) => exports.default.fetch(new URL(input, BASE).toString(), init);

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

/** A browser's cookie jar, reduced to what these tests need. */
class Cookies {
  private jar = new Map<string, string>();
  keep(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const eq = pair.indexOf("=");
      this.jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
  }
  header() {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

export interface Connection {
  token: string;
  userId: string;
  orgId: string;
}

async function registerClient(): Promise<string> {
  // Dynamic Client Registration, as an older MCP client would. "native"
  // because the test's redirect URI is plain http on localhost.
  const res = await fetchWorker("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "vitest client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      application_type: "native",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  const body = (await res.json()) as { client_id: string };
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.client_id;
}

/**
 * Signs a user up (or in) and connects them, returning their access token.
 * `chooseOrg` answers the "which company?" page if the user has several.
 */
// Step 16: what a client asks for by default: sign-in plus both Stockroom scopes.
export const FULL_SCOPE = "openid profile email offline_access stockroom:read stockroom:write";

export async function connect(user: { email: string; name: string; password?: string; signIn?: boolean; chooseOrg?: string; scope?: string }): Promise<Connection> {
  const password = user.password ?? "correct-horse-battery-staple";
  const cookies = new Cookies();
  const clientId = await registerClient();

  const verifierBytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = b64url(verifierBytes);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URL("/api/auth/oauth2/authorize", BASE);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: user.scope ?? FULL_SCOPE,
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  }).toString();

  // Each step answers { redirect: true, url } with the next page to visit.
  const step = async (res: Response) => {
    cookies.keep(res);
    const location = res.headers.get("location");
    const data = location ? { url: location } : ((await res.json()) as { url?: string; message?: string });
    expect(data.url, JSON.stringify(data)).toBeTruthy();
    return new URL(data.url as string, BASE);
  };
  const post = (path: string, body: Record<string, unknown>) =>
    fetchWorker(`/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", origin: BASE, cookie: cookies.header() },
      body: JSON.stringify(body),
      redirect: "manual",
    });

  let next = await step(await fetchWorker(authorize.toString(), { redirect: "manual", headers: { accept: "application/json" } }));
  expect(next.pathname).toBe("/login");
  const loginQuery = next.search.slice(1);
  next = await step(
    user.signIn
      ? await post("/sign-in/email", { email: user.email, password, oauth_query: loginQuery })
      : await post("/sign-up/email", { email: user.email, password, name: user.name, oauth_query: loginQuery }),
  );

  if (next.pathname === "/choose-company") {
    expect(user.chooseOrg, "the user has several companies: pass chooseOrg").toBeTruthy();
    const query = next.search.slice(1);
    const setActive = await post("/organization/set-active", { organizationId: user.chooseOrg, oauth_query: query });
    cookies.keep(setActive);
    // Thrown (not expect) so a test can assert that choosing a company the
    // user does not belong to is refused.
    if (setActive.status !== 200) throw new Error(`set-active refused (${setActive.status}): ${await setActive.text()}`);
    next = await step(await post("/oauth2/continue", { postLogin: true, oauth_query: query }));
  }

  if (next.pathname === "/consent") {
    next = await step(await post("/oauth2/consent", { accept: true, oauth_query: next.search.slice(1) }));
  }
  const code = next.searchParams.get("code");
  expect(code, next.toString()).toBeTruthy();

  const tokenRes = await fetchWorker("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code as string,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: `${BASE}/mcp`,
    }),
  });
  const tokens = (await tokenRes.json()) as { access_token: string };
  expect(tokenRes.status, JSON.stringify(tokens)).toBe(200);
  const claims = JSON.parse(atob(tokens.access_token.split(".")[1].replaceAll("-", "+").replaceAll("_", "/"))) as Record<string, string>;
  return { token: tokens.access_token, userId: claims.sub, orgId: claims["https://stockroom.example/org_id"] };
}

let nextId = 1;
/** Sends one MCP request with a token. Returns the HTTP status and the parsed JSON-RPC reply. */
export async function rpcRaw(token: string | null, method: string, params: Record<string, unknown> = {}, mcpName?: string, clientCapabilities: Record<string, unknown> = {}) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (mcpName) headers["mcp-name"] = mcpName;
  const response = await fetchWorker("/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
        },
      },
    }),
  });
  const text = await response.text();
  return { response, text, body: text ? parseRpc(text) : null };
}

/** Like rpcRaw, but expects HTTP 200. */
export async function rpc(token: string, method: string, params: Record<string, unknown> = {}, mcpName?: string) {
  const { response, text, body } = await rpcRaw(token, method, params, mcpName);
  expect(response.status, text).toBe(200);
  return body;
}

export const callTool = (token: string, name: string, args: Record<string, unknown> = {}) =>
  rpc(token, "tools/call", { name, arguments: args }, name);

/**
 * Step 16: calls a tool that may need the user's confirmation, the way a
 * client WITHOUT elicitation does: the first call returns a sealed
 * confirmation_token and the word to type; the second call sends both back
 * (standing in for the user typing it). A call that needs no confirmation
 * (a read, or a member refused with 403) is returned as it is.
 */
export async function callConfirmed(token: string, name: string, args: Record<string, unknown> = {}) {
  const first = await callTool(token, name, args);
  const needs = first.result?.structuredContent?.needs_confirmation === true;
  if (!needs) return first;
  const { confirmation_token, confirm_word } = first.result.structuredContent as { confirmation_token: string; confirm_word: string };
  return callTool(token, name, { ...args, confirmation_token, confirm_text: confirm_word });
}

/** Step 16: a client that can show an elicitation form says so in its capabilities. */
export const ELICITATION_CAPABILITY = { elicitation: { form: {} } };

// Step 14: a client that supports the MCP Tasks extension says so on EVERY
// request (2026-07-28: capabilities travel in _meta, not in a handshake).
export const TASKS_CAPABILITY = { extensions: { "io.modelcontextprotocol/tasks": {} } };

/** One request from a client WITH the Tasks extension. For tasks/*, Mcp-Name is the task id. */
export async function taskRpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const name = method === "tools/call" ? (params.name as string) : (params.taskId as string | undefined);
  const { response, text, body } = await rpcRaw(token, method, params, name, TASKS_CAPABILITY);
  expect(response.status, text).toBe(200);
  return body;
}

// The server may answer as plain JSON or as a short SSE stream; accept both.
// Returns `any` on purpose: this reads arbitrary JSON-RPC replies, and the
// assertions in the tests check the shape at run time.
function parseRpc(text: string): any {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  const data = trimmed
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .find((line) => line.includes('"result"') || line.includes('"error"'));
  if (!data) throw new Error(`No JSON-RPC message in response: ${text}`);
  return JSON.parse(data);
}

/** Direct D1 access for test set-up only (adding, demoting or removing a member). */
export const db = () => env.AUTH_DB;

async function connected<T>(connectionString: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString });
  client.on("error", () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Direct Postgres access for test set-up and checks, as the test database's
 * superuser. A superuser BYPASSES row-level security, which is what set-up
 * needs, and what the query check uses on purpose: with the policies out of
 * the way, only each query's own org_id filter keeps companies apart.
 * The Worker under test never uses this; it connects as stockroom_app.
 */
export const sql = <T>(work: (client: pg.Client) => Promise<T>) => connected(env.TEST_OWNER_DATABASE_URL, work);

/** A plain connection as the connector role, with NO company set (outside forTenant). */
export const asConnectorWithoutTenant = <T>(work: (client: pg.Client) => Promise<T>) => connected(env.HYPERDRIVE.connectionString, work);

/** The same, on the DEDICATED (enterprise) test database. */
export const sqlDedicated = <T>(work: (client: pg.Client) => Promise<T>) => connected(env.TEST_OWNER_DEDICATED_DATABASE_URL, work);

/**
 * Moves a company to the dedicated tier, as `npm run tenant:set-tier` does:
 * one row in the SHARED database's tenants table (written as that company,
 * because row-level security is forced).
 */
export async function makeDedicated(orgId: string): Promise<void> {
  await sql(async (client) => {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')", [orgId]);
    await client.query("COMMIT");
  });
}

/** Copies the demo company's sales into a company, as `npm run neon:seed-company` does. */
export async function seedCompany(orgId: string, database: "shared" | "dedicated" = "shared"): Promise<number> {
  return (database === "shared" ? sql : sqlDedicated)(async (client) => {
    await client.query("BEGIN");
    const copied = (await client.query<{ copied: number }>("SELECT copy_demo_company($1) AS copied", [orgId])).rows[0].copied;
    await client.query("COMMIT");
    return copied;
  });
}

export function uniqueEmail(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}@example.com`;
}

/**
 * Loads a policy set (policies/<set>/*.md) for a company and embeds its
 * product descriptions, with the TEST embedder, as `npm run embed` does with
 * the real model: split, embed outside the transaction, store inside one
 * transaction with the company set.
 */
export async function loadPolicies(orgId: string, set: string, database: "shared" | "dedicated" = "shared"): Promise<number> {
  const docs = env.TEST_POLICIES[set].map(({ documentId, text }) => splitDocument(documentId, text));
  const vectors = await Promise.all(docs.map((d) => embedPassages(testEmbedder, d)));
  return (database === "shared" ? sql : sqlDedicated)(async (client) => {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    let passages = 0;
    for (let i = 0; i < docs.length; i++) passages += (await replaceDocument(client, orgId, docs[i], vectors[i], testEmbedder.model, "test-setup")).passages;
    await client.query("SELECT copy_demo_descriptions($1)", [orgId]);
    const products = await productsToEmbed(client, orgId, testEmbedder.model);
    await saveProductVectors(client, orgId, products, await testEmbedder.embed(products.map((p) => p.text)), testEmbedder.model);
    await client.query("COMMIT");
    return passages;
  });
}
