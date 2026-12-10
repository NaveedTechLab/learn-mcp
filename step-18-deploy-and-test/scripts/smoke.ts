// npm run smoke:staging   (in CI: env from GitHub secrets; locally: from .env)
//
// Step 18: the post-deploy check of a LIVE environment, run in CI right after
// every staging deploy and before the production approval. The full
// cross-tenant suite (test/tenancy) already ran on this exact commit in the
// Workers runtime; this checks the same rules on the deployed Worker, with
// its real D1, Hyperdrive and Neon branch:
//   1. /mcp without a token is refused (401) and names its resource metadata.
//   2. Company A's and company B's tokens each see ONLY their own company.
//   3. Each company still reads its own orders through Hyperdrive and RLS.
//      (Both are seeded from the same demo sales, so rows look alike: data
//      leaks are proven by test/tenancy, not here.)
//   4. A staging token is REFUSED by production: its audience is the staging
//      /mcp, so environments never share sign-ins (book lesson 18.6).
//
// Needs SMOKE_URL (staging, no /mcp), PRODUCTION_URL, and two staging accounts:
// SMOKE_A_EMAIL / SMOKE_A_PASSWORD and SMOKE_B_EMAIL / SMOKE_B_PASSWORD, each in
// ONE company. Prints no password or token. Exits 1 on any failure.
import { getAccessToken } from "./eval-auth.ts";

const PROTOCOL_VERSION = "2026-07-28";

function required(name: string): string {
  const value = process.env[name];
  if (!value || value.startsWith("replace-")) {
    console.error(`${name} is not set (a CI secret, or .env locally).`);
    process.exit(1);
  }
  return value;
}

let failures = 0;
function check(ok: boolean, what: string): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures++;
}

/** One tools/call over Streamable HTTP, the way a 2026-07-28 client sends it (no handshake). */
async function callTool(base: string, token: string, name: string, args: Record<string, unknown> = {}): Promise<{ status: number; result?: { structuredContent?: Record<string, unknown>; isError?: boolean } }> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION, "io.modelcontextprotocol/clientInfo": { name: "stockroom-smoke", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} },
      },
    }),
  });
  const text = await res.text();
  if (!res.ok) return { status: res.status };
  const json = text.trim().startsWith("{") ? text : (text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).find((l) => l.includes('"result"')) ?? "{}");
  return { status: res.status, result: (JSON.parse(json) as { result?: { structuredContent?: Record<string, unknown>; isError?: boolean } }).result };
}

type Company = { name: string; current: boolean };

async function main(): Promise<void> {
  const base = required("SMOKE_URL").replace(/\/+$/, "").replace(/\/mcp$/, "");
  const production = required("PRODUCTION_URL").replace(/\/+$/, "").replace(/\/mcp$/, "");

  // 1. No token.
  const anon = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  check(anon.status === 401 && (anon.headers.get("www-authenticate") ?? "").includes("resource_metadata"), `no token -> 401 with resource_metadata (got ${anon.status})`);

  // 2. Each company sees only itself.
  const tokenA = await getAccessToken(base, { email: required("SMOKE_A_EMAIL"), password: required("SMOKE_A_PASSWORD") });
  const tokenB = await getAccessToken(base, { email: required("SMOKE_B_EMAIL"), password: required("SMOKE_B_PASSWORD") });
  const companiesA = ((await callTool(base, tokenA, "list_my_companies")).result?.structuredContent?.companies ?? []) as Company[];
  const companiesB = ((await callTool(base, tokenB, "list_my_companies")).result?.structuredContent?.companies ?? []) as Company[];
  const currentA = companiesA.find((c) => c.current)?.name;
  const currentB = companiesB.find((c) => c.current)?.name;
  check(companiesA.length === 1 && companiesB.length === 1, "each smoke account belongs to exactly one company");
  check(!!currentA && !!currentB && currentA !== currentB, "A's and B's connections are for different companies");
  check(!companiesA.some((c) => c.name === currentB) && !companiesB.some((c) => c.name === currentA), "neither company appears in the other's list");

  // 3. Each company reads its own orders (Hyperdrive, RLS and the tenant router work live).
  const ordersA = (await callTool(base, tokenA, "list_orders", { page_size: 5 })).result;
  const ordersB = (await callTool(base, tokenB, "list_orders", { page_size: 5 })).result;
  check(!ordersA?.isError && !ordersB?.isError && Array.isArray(ordersA?.structuredContent?.orders) && Array.isArray(ordersB?.structuredContent?.orders), "list_orders works for A (shared tier) and B (dedicated tier)");

  // 4. A staging token does not open production.
  const cross = await callTool(production, tokenA, "list_my_companies");
  check(cross.status === 401, `staging token on production -> 401 (got ${cross.status})`);

  console.log(failures === 0 ? "Smoke test passed." : `Smoke test FAILED: ${failures} check(s).`);
  if (failures) process.exit(1);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
