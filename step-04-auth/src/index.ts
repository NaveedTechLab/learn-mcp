import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { type McpRequestContext, McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { getAuth } from "./auth";
import { chooseCompanyPage, consentPage, loginPage } from "./pages";
import { registerPrompts } from "./prompts";
import { registerResources } from "./resources";
import { type Caller, listCompanyMembers, resolveCaller } from "./tenant";
import { registerTools } from "./tools";

// The factory runs on EVERY request and builds a fresh McpServer for it, for
// the one caller that request's token proved. Nothing about a request lives
// in module scope, so concurrent requests never share a user or company.
function createServer(ctx: McpRequestContext): McpServer {
  // Set below, from the verified token only; never from anything the model sends.
  const caller = ctx.authInfo?.extra?.caller as Caller | undefined;
  if (!caller) throw new Error("No verified caller: /mcp must be reached through requireMcpAuth.");

  const server = new McpServer({ name: "learn-mcp-step-04", version: "1.0.0" });
  registerTools(server, env.NOTES, {
    caller,
    listMembers: () => listCompanyMembers(getAuth(), caller),
    onNotesChanged: notesChanged,
  });
  registerResources(server, env.NOTES, caller);
  registerPrompts(server);
  return server;
}

// Created ONCE: it holds only the factory, the route and its notification bus.
const mcpHandler = createMcpHandler(createServer, {
  route: "/mcp",
  // The 401 challenge must be readable by browser-based clients (MCP Inspector).
  corsOptions: { exposeHeaders: "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version" },
});

// After a note is created or deleted, tell listening clients the note:// list
// changed. The notice carries no data: each client re-lists and sees only its
// own user's notes. Step 15 (Events) delivers per-company events properly.
function notesChanged(): void {
  mcpHandler.notify.resourcesChanged();
}

// Discovery documents and the auth API may be read from a browser on another
// origin (MCP Inspector), so they carry CORS headers. They hold no secrets.
const DISCOVERY_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
  "access-control-expose-headers": "WWW-Authenticate",
};

// Only endpoints an app calls WITHOUT cookies get open CORS: discovery, token
// exchange, client registration and the public keys. Cookie-based endpoints
// (sign-in, consent, choose company) are same-origin only.
const CROSS_ORIGIN_PATHS = ["/.well-known/", "/api/auth/oauth2/token", "/api/auth/oauth2/register", "/api/auth/jwks"];

function withHeaders(response: Response, headers: Record<string, string>): Response {
  const copy = new Response(response.body, response);
  for (const [k, v] of Object.entries(headers)) copy.headers.set(k, v);
  return copy;
}

/** /mcp behind the token check. Built once per copy of the Worker. */
let protectedMcp: ((request: Request) => Promise<Response>) | undefined;
function getProtectedMcp() {
  const auth = getAuth();
  protectedMcp ??= requireMcpAuth(
    auth,
    async (request, claims) => {
      // The token is valid (signature, issuer, audience = this /mcp, expiry).
      // Now: is this user still a member of the token's company, and with
      // which role? Looked up in D1 on every request.
      const result = await resolveCaller(auth, claims);
      if (!result.ok) {
        return Response.json(
          { jsonrpc: "2.0", error: { code: -32001, message: result.message }, id: null },
          { status: result.status },
        );
      }
      const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      return mcpHandler.fetch(request, {
        authInfo: {
          token,
          clientId: result.caller.clientId,
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: claims.exp,
          resource: new URL(`${env.BETTER_AUTH_URL}/mcp`),
          extra: { caller: result.caller },
        },
      });
    },
    { resource: `${env.BETTER_AUTH_URL}/mcp` },
  );
  return protectedMcp;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/mcp") {
      // A CORS preflight carries no token; answer it without the auth check.
      if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
      return withHeaders(await getProtectedMcp()(request), { "access-control-expose-headers": "WWW-Authenticate" });
    }

    // OAuth discovery (protected-resource and authorization-server metadata)
    // and the auth API (sign-in, authorize, token, register, JWKS, ...).
    if (path.startsWith("/.well-known/") || path.startsWith("/api/auth/")) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: DISCOVERY_CORS });
      const response = await getAuth().handler(request);
      return CROSS_ORIGIN_PATHS.some((p) => path.startsWith(p)) ? withHeaders(response, DISCOVERY_CORS) : response;
    }

    if (request.method === "GET") {
      if (path === "/login") return loginPage();
      if (path === "/consent") return consentPage();
      if (path === "/choose-company") return chooseCompanyPage();
      if (path === "/") {
        return new Response("learn-mcp-step-04 is running. The MCP endpoint is /mcp (sign-in required).\n", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
