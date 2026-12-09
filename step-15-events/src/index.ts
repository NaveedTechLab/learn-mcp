import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { type McpRequestContext, McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { getAuth } from "./auth";
import { inviteMember, listCompanyMembers, listMyCompanies, removeMember } from "./companies";
import { connectionFor, DatabaseUnavailableError, forTenant, placementFor, TenantPlacementError } from "./db";
import { acceptInvitationPage, chooseCompanyPage, consentPage, loginPage } from "./pages";
import { getPlaybook, savePlaybook } from "./playbook";
import { getSettings, updateSettings } from "./settings";
import { skillsFor } from "./skills";
import { buildContext, resolveMembership, type TenantContext, tenantLog, tenantObjectName } from "./tenant";
import { handleImportBatch, type ImportMessage } from "./imports";
import { consumerDeps } from "./import-deps";
import { APPROVAL_EVENT, CONFIRMATION_EVENT } from "./reports";
import { type Embedder, testEmbedder, workersAiEmbedder } from "./embeddings";
import { registerTools, type ToolContext } from "./tools";
import { registerWidgets } from "./widgets";
import { handleEventBatch } from "./event-delivery";
import { eventDeliveryDeps, hubFor, publishFor, sendEventMessages, sweepUnpublished } from "./event-deps";
import { checkWebhookUrl, dohResolver, postWebhook, publishPending } from "./events";
import { registerEvents } from "./events-mcp";

// The Durable Object class must be exported by the Worker that defines it
// (wrangler.jsonc: durable_objects, migrations).
export { UserState } from "./user-state";
// The Workflow class must be exported too (wrangler.jsonc: workflows).
export { SalesReportWorkflow } from "./report-workflow";
// Step 15: one EventHub per company (webhook subscriptions).
export { EventHub } from "./event-hub";

/** bge-m3 on Workers AI, or the deterministic test embedder when the tests ask for it. */
function chooseEmbedder(): Embedder {
  return (env.EMBEDDER as string) === "test" ? testEmbedder : workersAiEmbedder(env.AI);
}

// The factory runs on EVERY request and builds a fresh McpServer for it, for
// the one tenant context that request's token proved. Nothing about a request
// lives in module scope, so concurrent requests never share a user or company.
function createServer(request: McpRequestContext): McpServer {
  // Set below, from the verified token only; never from anything the model sends.
  const ctx = request.authInfo?.extra?.tenant as TenantContext | undefined;
  if (!ctx) throw new Error("No tenant context: /mcp must be reached through requireMcpAuth.");

  const auth = getAuth();
  // The tenant router's answer, fixed for this request: the connection string
  // of THIS company's database (shared or dedicated). Tools only get db(work),
  // which runs inside forTenant with the company set, so they never know or
  // choose the tier.
  const connection = connectionFor(env, ctx.placement);
  const db: ToolContext["db"] = (work, options) => forTenant(connection, ctx.orgId, work, options);

  // This person's own UserState Durable Object (step 11). The name comes
  // ONLY from the verified context (org:<orgId>:user:<userId>), never from
  // anything the model sends. Getting a stub is free and makes no request.
  const state = env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(ctx)));

  const server = new McpServer({ name: "learn-mcp-step-15", version: "1.0.0" });
  registerTools(server, {
    ctx,
    db,
    state,
    embedder: chooseEmbedder(),
    // The producer side of the order-imports queue (step 12). One sendBatch
    // call for all of an import's messages (at most 10).
    enqueueImport: async (messages: ImportMessage[]) => {
      await env.ORDER_IMPORTS.sendBatch(messages.map((body) => ({ body, contentType: "json" })));
    },
    // The report Workflow (step 13; a task's engine from step 14). The tools
    // and the task methods only ever pass a run id they first found in THIS
    // company's sales_reports rows, and the params carry the envelope built
    // from the verified context.
    reports: {
      start: async (runId, params) => {
        await env.REPORT_WORKFLOW.create({ id: runId, params });
      },
      engineStatus: async (runId) => {
        try {
          const s = await (await env.REPORT_WORKFLOW.get(runId)).status();
          return { status: s.status, error: s.error?.message ?? null };
        } catch {
          // Not found by the engine (for example, its history was cleaned up).
          return { status: "unknown", error: null };
        }
      },
      sendApproval: async (runId, payload) => {
        await (await env.REPORT_WORKFLOW.get(runId)).sendEvent({ type: APPROVAL_EVENT, payload });
      },
      // Step 14: the answer to a long report's size question (tasks/update),
      // and cancelling a task (tasks/cancel) by TERMINATING its instance: a
      // terminated run runs no further step, so nothing is saved after it.
      sendConfirmation: async (runId, payload) => {
        await (await env.REPORT_WORKFLOW.get(runId)).sendEvent({ type: CONFIRMATION_EVENT, payload });
      },
      terminate: async (runId) => {
        const instance = await env.REPORT_WORKFLOW.get(runId);
        const { status } = await instance.status();
        // Terminating a run that already ended throws; there is nothing to stop.
        if (status !== "complete" && status !== "errored" && status !== "terminated") await instance.terminate();
      },
    },
    // Step 15: this company's unpublished events (the outbox) to the events queue.
    events: {
      publish: async () => {
        await publishPending(db, ctx.orgId, sendEventMessages);
      },
    },
    company: {
      listMembers: () => listCompanyMembers(auth, ctx),
      listMine: () => listMyCompanies(auth, ctx),
      invite: (email, role) => inviteMember(auth, ctx, env.BETTER_AUTH_URL, email, role),
      remove: (email) => removeMember(auth, ctx, email),
      getSettings: () => getSettings(ctx, env.KV, db),
      updateSettings: (changes) => updateSettings(ctx, env.KV, db, changes),
      getPlaybook: () => getPlaybook(ctx, db),
      savePlaybook: (playbook) => savePlaybook(ctx, db, playbook),
    },
  });
  // The ui:// screens the tools point to (step 09). Static pages, the same
  // for every company; the data comes in each tool result.
  registerWidgets(server);
  // The Events extension (step 15): events/list, poll, stream (push),
  // subscribe and unsubscribe (webhook), for THIS caller's company only. The
  // hub is named from the verified company: org:<orgId>.
  const hub = hubFor(ctx.orgId);
  registerEvents(server, {
    ctx,
    db,
    hub: {
      upsert: (sub) => hub.upsert(sub),
      remove: (id, userId) => hub.remove(id, userId),
    },
    checkUrl: (url) => checkWebhookUrl(url, dohResolver),
    post: postWebhook,
  });
  // Skills over MCP (step 10): the shared monthly-sales-review skill plus this
  // company's own company-playbook skill, built from ITS rows in Neon. The
  // functions are bound to this request's company, like the tools' db().
  skillsFor(
    {
      playbook: () => getPlaybook(ctx, db),
      settings: async () => (await getSettings(ctx, env.KV, db)).settings,
    },
    (error) => tenantLog(ctx, "playbook_skill_unavailable", { error: (error as Error).message }),
  ).attach(server);
  return server;
}

// Created ONCE: it holds only the factory and the route, no per-request state.
const mcpHandler = createMcpHandler(createServer, {
  route: "/mcp",
  // The 401 challenge must be readable by browser-based clients (MCP Inspector).
  corsOptions: { exposeHeaders: "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version" },
});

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
// (sign-in, consent, choose company, accept invitation) are same-origin only.
const CROSS_ORIGIN_PATHS = ["/.well-known/", "/api/auth/oauth2/token", "/api/auth/oauth2/register", "/api/auth/jwks"];

function withHeaders(response: Response, headers: Record<string, string>): Response {
  const copy = new Response(response.body, response);
  for (const [k, v] of Object.entries(headers)) copy.headers.set(k, v);
  return copy;
}

function rpcError(status: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }, { status });
}

/** /mcp behind the token check. Built once per copy of the Worker. */
let protectedMcp: ((request: Request) => Promise<Response>) | undefined;
function getProtectedMcp() {
  const auth = getAuth();
  protectedMcp ??= requireMcpAuth(
    auth,
    async (request, claims) => {
      // The token is valid (signature, issuer, audience = this /mcp, expiry).
      // Now resolve the TENANT CONTEXT, once for this request:
      //   1. is this user still a member of the token's company, and with
      //      which role? (D1, on every request)
      //   2. where does that company's data live? (the tenants table, read
      //      as that company under row-level security)
      const member = await resolveMembership(auth, claims);
      if (!member.ok) return rpcError(member.status, member.message);
      let ctx: TenantContext;
      try {
        const placement = await placementFor(env.HYPERDRIVE.connectionString, member.membership.orgId);
        ctx = buildContext(member.membership, placement, crypto.randomUUID());
      } catch (error) {
        if (error instanceof TenantPlacementError) return rpcError(503, error.message);
        if (!(error instanceof DatabaseUnavailableError)) console.error("tenant placement lookup failed:", (error as Error).message);
        return rpcError(503, "The sales database could not be reached just now. Wait a moment and try again.");
      }
      tenantLog(ctx, "mcp_request", { method: request.headers.get("mcp-method") ?? "unknown" });

      const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
      return mcpHandler.fetch(request, {
        authInfo: {
          token,
          clientId: ctx.clientId,
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: claims.exp,
          resource: new URL(`${env.BETTER_AUTH_URL}/mcp`),
          extra: { tenant: ctx },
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
    // and the auth API (sign-in, authorize, token, register, JWKS, accept
    // invitation, ...).
    if (path.startsWith("/.well-known/") || path.startsWith("/api/auth/")) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: DISCOVERY_CORS });
      const response = await getAuth().handler(request);
      return CROSS_ORIGIN_PATHS.some((p) => path.startsWith(p)) ? withHeaders(response, DISCOVERY_CORS) : response;
    }

    if (request.method === "GET") {
      if (path === "/login") return loginPage();
      if (path === "/consent") return consentPage();
      if (path === "/choose-company") return chooseCompanyPage();
      if (path === "/accept-invitation") return acceptInvitationPage();
      if (path === "/") {
        return new Response("learn-mcp-step-15 is running (multi-tenant). The MCP endpoint is /mcp (sign-in required).\n", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
    }
    return new Response("Not found", { status: 404 });
  },

  // The CONSUMER of all four queues (wrangler.jsonc: queues.consumers).
  // Cloudflare calls this with a batch of messages from ONE queue, separately
  // from any MCP request; the queue's name says which handler it is for.
  async queue(batch, _env, _ctx) {
    const deadLetter = batch.queue.endsWith("-dlq");
    if (batch.queue.includes("-events")) {
      await handleEventBatch(batch, eventDeliveryDeps, deadLetter);
      return;
    }
    // Imported orders can reach the monthly target: publish their events too.
    await handleImportBatch(batch, { ...consumerDeps, publishEvents: publishFor }, deadLetter);
  },

  // The daily cron trigger (wrangler.jsonc: triggers): the events sweeper.
  async scheduled(_controller, _env, ctx) {
    ctx.waitUntil(sweepUnpublished());
  },
} satisfies ExportedHandler<Env>;
