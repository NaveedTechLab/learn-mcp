import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { connectionFor, forTenant, SHARED_PLACEMENT } from "../src/db";
import type { EventDeliveryDeps } from "../src/event-delivery";
import { eventDeliveryDeps, hubFor } from "../src/event-deps";
import { checkWebhookUrl, type PostResult, secretBytes, signWebhook } from "../src/events";
import { type EventsMcpDeps, registerEvents } from "../src/events-mcp";
import type { TenantContext } from "../src/tenant";
import type { Connection } from "./helpers";

// Helpers for the events tests (step 15). The Worker's own /mcp uses the real
// network for webhooks (DNS over HTTPS, a real POST). Tests must not, so they
// build the same events methods on their own McpServer with a FAKE network:
// a resolver that knows a few test host names, and a recording webhook
// receiver that checks every signature. Everything else is real: Neon (the
// test Postgres, as the connector role under row-level security), the
// company's EventHub Durable Object and D1.

/** Test host names: public-looking ones resolve to a public address, the rest to private ones. */
export const fakeResolver = async (host: string): Promise<string[]> => {
  if (host.endsWith(".private.test-hooks.example")) return ["10.0.0.7"];
  if (host.endsWith(".v6private.test-hooks.example")) return ["fd00::1"];
  if (host.endsWith(".test-hooks.example")) return ["203.0.112.10", "2606:4700::1111"];
  throw new Error("NXDOMAIN");
};

export const fakeCheckUrl = (url: string) => checkWebhookUrl(url, fakeResolver);

/** A webhook secret as a client SDK makes it: whsec_ + base64 of 32 random bytes. */
export function newSecret(): string {
  return `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;
}

export interface Received {
  url: string;
  headers: Record<string, string>;
  body: string;
  validSignature: boolean;
}

/**
 * A recording webhook receiver. It answers the verification challenge
 * (unless `refuseChallenge`), checks every signature with the secret its URL
 * was registered with, and answers deliveries with `status`.
 */
export function fakeReceiver(options: { status?: number; refuseChallenge?: boolean } = {}) {
  const secrets = new Map<string, string>();
  const received: Received[] = [];
  const post = async (url: URL, headers: Record<string, string>, body: string): Promise<PostResult> => {
    const secret = secretBytes(secrets.get(url.toString()) ?? "");
    const expected = secret ? await signWebhook(secret, headers["webhook-id"], Number(headers["webhook-timestamp"]), body) : "";
    received.push({ url: url.toString(), headers, body, validSignature: headers["webhook-signature"] === expected });
    const parsed = JSON.parse(body) as { type?: string; challenge?: string };
    if (parsed.type === "verification") {
      return options.refuseChallenge ? { status: 200, body: "{}" } : { status: 200, body: JSON.stringify({ challenge: parsed.challenge }) };
    }
    return { status: options.status ?? 200, body: "" };
  };
  return {
    post,
    received,
    /** Tells the receiver which secret a URL uses (as the client would know it). */
    knows: (url: string, secret: string) => secrets.set(new URL(url).toString(), secret),
    events: () => received.filter((r) => !r.body.includes('"verification"')),
  };
}

/** The tenant context a request of this connection would resolve to. */
export function contextFor(conn: Connection, placement = SHARED_PLACEMENT): TenantContext {
  return { orgId: conn.orgId, userId: conn.userId, role: "admin", tier: placement.tier, placement, clientId: "test", requestId: crypto.randomUUID() };
}

/**
 * An /mcp handler with ONLY the events methods, bound to one caller, with a
 * fake network. Same code as the Worker's (registerEvents), same database
 * and EventHub.
 */
export function eventsHandler(conn: Connection, overrides: Partial<EventsMcpDeps> = {}, placement = SHARED_PLACEMENT) {
  const ctx = contextFor(conn, placement);
  const connection = connectionFor(env, placement);
  const hub = hubFor(conn.orgId);
  const deps: EventsMcpDeps = {
    ctx,
    db: (work, options) => forTenant(connection, ctx.orgId, work, options),
    hub: { upsert: (s) => hub.upsert(s), remove: (id, userId) => hub.remove(id, userId) },
    checkUrl: fakeCheckUrl,
    post: async () => ({ status: 200, body: "" }),
    stream: { maxMs: 1500, pollMs: 200, heartbeatMs: 500 },
    ...overrides,
  };
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "events-test", version: "1.0.0" });
      registerEvents(server, deps);
      return server;
    },
    { route: "/mcp" },
  );
  let id = 1;
  return async (method: string, params: Record<string, unknown> = {}) => {
    const response = await handler(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: id++,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
              "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
            },
          },
        }),
      }),
      env,
      { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext,
    );
    const text = await response.text();
    return { status: response.status, text, messages: parseAll(text) };
  };
}

/** Every JSON-RPC message in a reply (plain JSON or an SSE stream). */
// `any` on purpose: these are arbitrary JSON-RPC messages, checked by the tests.
export function parseAll(text: string): any[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("{")) return [JSON.parse(trimmed)];
  return trimmed
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
}

/** The final reply (result or error) among a reply's messages. */
// `any` on purpose, as in parseAll.
export const finalOf = (messages: any[]) => messages.find((m) => "result" in m || "error" in m);

/** The consumer's deps with the fake network: real D1, Neon and EventHub. */
export function deliveryDeps(post: EventDeliveryDeps["post"], enqueued: unknown[] = []): EventDeliveryDeps {
  return { ...eventDeliveryDeps, checkUrl: fakeCheckUrl, post, enqueue: async (m) => void enqueued.push(...m) };
}
