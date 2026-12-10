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
import { ALL_SCOPES, confirmationCodec, guardTools, SCOPES } from "./guard";
import { recordAudit } from "./audit";
import { SERVER_INSTRUCTIONS } from "./untrusted";
import { currentTraceId, withSpan } from "./telemetry";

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

/** The HMAC key for confirmations: its own secret, never BETTER_AUTH_SECRET (one key per purpose). */
function confirmStateKey(): string {
  const key = env.CONFIRM_STATE_KEY;
  if (!key || key.length < 32) {
    throw new Error("CONFIRM_STATE_KEY is missing or shorter than 32 characters. Set it in .dev.vars (local) or with `wrangler secret put` (deployed).");
  }
  return key;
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

  // Step 16: confirmations of destructive tools are sealed with
  // CONFIRM_STATE_KEY and bound to THIS request's verified company, user and
  // app (src/guard.ts). The SDK verifies every echoed requestState with it
  // BEFORE any handler runs, and refuses one that was changed, expired or
  // made for someone else.
  const codec = confirmationCodec(confirmStateKey(), ctx);
  const server = new McpServer(
    { name: "learn-mcp-step-19", version: "1.0.0" },
    { instructions: SERVER_INSTRUCTIONS, requestState: { verify: codec.verify } },
  );
  // Step 16: the guard goes on FIRST, so every tool registered below (and
  // by registerAppTool) gets its scope, confirmation, data note and audit.
  guardTools(server, {
    ctx,
    codec,
    useOnce: (nonce, expiresAt) => state.useConfirmation(nonce, expiresAt),
    audit: async (entry) => {
      // Step 17: THE structured log line of a tool call (Workers Logs). Search
      // it by event = "tool_call", tool, outcome, error_type or trace_id. Ids
      // and fixed words only: no arguments, results, emails or names.
      tenantLog(ctx, "tool_call", {
        tool: entry.tool,
        outcome: entry.outcome,
        duration_ms: entry.durationMs,
        ...(entry.errorType ? { error_type: entry.errorType } : {}),
        trace_id: currentTraceId(),
      });
      try {
        await db((client) => recordAudit(client, ctx, entry));
      } catch (error) {
        // Never fail the user's call over its audit row; the log line above stays.
        tenantLog(ctx, "audit_write_failed", { tool: entry.tool, error: (error as Error).message.slice(0, 200) });
      }
    },
  });
  registerTools(server, {
    ctx,
    db,
    state,
    embedder: chooseEmbedder(),
    // The producer side of the order-imports queue (step 12). One sendBatch
    // call for all of an import's messages (at most 10).
    enqueueImport: async (messages: ImportMessage[]) => {
      // Cloudflare traces queue_sendBatch itself; this span adds which queue
      // and how many messages, under the tool call (OpenTelemetry messaging names).
      await withSpan("queue.send order-imports", { "messaging.system": "cloudflare_queues", "messaging.destination.name": "order-imports", "messaging.batch.message_count": messages.length }, () =>
        env.ORDER_IMPORTS.sendBatch(messages.map((body) => ({ body, contentType: "json" }))),
      );
    },
    // The report Workflow (step 13; a task's engine from step 14). The tools
    // and the task methods only ever pass a run id they first found in THIS
    // company's sales_reports rows, and the params carry the envelope built
    // from the verified context.
    reports: {
      // Step 17: Cloudflare does not trace Workflow calls by itself, so each
      // gets a span named workflow.<what>, with the run id (a random uuid).
      start: async (runId, params) => {
        await withSpan("workflow.create", { "workflow.name": "sales-report", "workflow.run_id": runId }, () => env.REPORT_WORKFLOW.create({ id: runId, params }));
      },
      engineStatus: async (runId) => {
        try {
          const s = await withSpan("workflow.status", { "workflow.name": "sales-report", "workflow.run_id": runId }, async () => (await env.REPORT_WORKFLOW.get(runId)).status());
          return { status: s.status, error: s.error?.message ?? null };
        } catch {
          // Not found by the engine (for example, its history was cleaned up).
          return { status: "unknown", error: null };
        }
      },
      sendApproval: async (runId, payload) => {
        await withSpan("workflow.send_event", { "workflow.name": "sales-report", "workflow.run_id": runId, "workflow.event": APPROVAL_EVENT }, async () =>
          (await env.REPORT_WORKFLOW.get(runId)).sendEvent({ type: APPROVAL_EVENT, payload }),
        );
      },
      // Step 14: the answer to a long report's size question (tasks/update),
      // and cancelling a task (tasks/cancel) by TERMINATING its instance: a
      // terminated run runs no further step, so nothing is saved after it.
      sendConfirmation: async (runId, payload) => {
        await withSpan("workflow.send_event", { "workflow.name": "sales-report", "workflow.run_id": runId, "workflow.event": CONFIRMATION_EVENT }, async () =>
          (await env.REPORT_WORKFLOW.get(runId)).sendEvent({ type: CONFIRMATION_EVENT, payload }),
        );
      },
      terminate: async (runId) => {
        await withSpan("workflow.terminate", { "workflow.name": "sales-report", "workflow.run_id": runId }, async () => {
          const instance = await env.REPORT_WORKFLOW.get(runId);
          const { status } = await instance.status();
          // Terminating a run that already ended throws; there is nothing to stop.
          if (status !== "complete" && status !== "errored" && status !== "terminated") await instance.terminate();
        });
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

// Step 16: the auth endpoints a stranger can hammer without signing in.
const LIMITED_AUTH_PATHS = ["/api/auth/sign-in/", "/api/auth/sign-up/", "/api/auth/oauth2/register"];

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
      // Step 16: a per-person request limit (Cloudflare's rate limiting
      // binding), on top of step 11's exact write limit in UserState. Keyed by
      // the verified company and user, never by anything the client sends.
      const { success } = await env.MCP_LIMITER.limit({ key: tenantObjectName(ctx) });
      if (!success) {
        tenantLog(ctx, "mcp_rate_limited", {});
        return withHeaders(rpcError(429, "Too many requests from you in the last minute. Wait a minute, then try again."), { "retry-after": "60" });
      }
      tenantLog(ctx, "mcp_request", { method: request.headers.get("mcp-method") ?? "unknown", trace_id: currentTraceId() });

      return mcpHandler.fetch(request, {
        authInfo: {
          // Step 16: no token passthrough. The user's token was issued for
          // THIS server only (its audience); nothing past this line needs it,
          // so it is not handed on at all. A call to another service would use
          // the server's own credentials (book lesson 18.6).
          token: "(withheld)",
          clientId: ctx.clientId,
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: claims.exp,
          resource: new URL(`${env.BETTER_AUTH_URL}/mcp`),
          extra: { tenant: ctx },
        },
      });
    },
    {
      resource: `${env.BETTER_AUTH_URL}/mcp`,
      // Step 16: every /mcp request needs stockroom:read; write tools also
      // need stockroom:write (checked per tool by the guard). A token without
      // them gets 403 insufficient_scope, so the client can step up. The 401
      // challenge names every scope, so clients ask for them when they connect.
      requiredScopes: [SCOPES.read],
      challengeScopes: [...ALL_SCOPES],
    },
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
      // Step 16: slow down password guessing and registration floods, per
      // client IP. Cloudflare always sets cf-connecting-ip in production;
      // without it (local tests) there is no IP to key on.
      const ip = request.headers.get("cf-connecting-ip");
      if (request.method === "POST" && ip && LIMITED_AUTH_PATHS.some((p) => path.startsWith(p))) {
        const { success } = await env.AUTH_LIMITER.limit({ key: `ip:${ip}` });
        if (!success) return Response.json({ error: "too_many_requests", error_description: "Too many attempts from this address. Wait a minute, then try again." }, { status: 429, headers: { "retry-after": "60" } });
      }
      const response = await getAuth().handler(request);
      return CROSS_ORIGIN_PATHS.some((p) => path.startsWith(p)) ? withHeaders(response, DISCOVERY_CORS) : response;
    }

    if (request.method === "GET") {
      if (path === "/login") return loginPage();
      if (path === "/consent") return consentPage();
      if (path === "/choose-company") return chooseCompanyPage();
      if (path === "/accept-invitation") return acceptInvitationPage();
      if (path === "/") {
        return new Response("learn-mcp-step-19 is running (multi-tenant). The MCP endpoint is /mcp (sign-in required).\n", {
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
    // Step 17: one span per batch (the queue handler span is Cloudflare's own;
    // this one names the work). Each message's tenant envelope is re-checked
    // inside the handlers, which log with the company first.
    const span = { "messaging.system": "cloudflare_queues", "messaging.destination.name": batch.queue, "messaging.batch.message_count": batch.messages.length, "queue.dead_letter": deadLetter };
    if (batch.queue.includes("-events")) {
      await withSpan("queue.process events", span, () => handleEventBatch(batch, eventDeliveryDeps, deadLetter));
      return;
    }
    // Imported orders can reach the monthly target: publish their events too.
    await withSpan("queue.process order-imports", span, () => handleImportBatch(batch, { ...consumerDeps, publishEvents: publishFor }, deadLetter));
  },

  // The daily cron trigger (wrangler.jsonc: triggers): the events sweeper.
  async scheduled(_controller, _env, ctx) {
    ctx.waitUntil(sweepUnpublished());
  },
} satisfies ExportedHandler<Env>;
