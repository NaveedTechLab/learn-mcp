import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerTools } from "./tools";

// The factory runs on EVERY request and builds a fresh McpServer for it.
// Nothing about a request lives in module scope, so concurrent requests
// never share state, and any copy of the Worker can answer any request.
// The notes themselves live in Workers KV (env.NOTES), which every copy can read.
// `env` from "cloudflare:workers" holds bindings only (no request data), so
// reading it inside the factory is safe.
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "1.0.0" });
  registerTools(server, env.NOTES);
  return server;
}

// The handler is created ONCE, when the Worker starts. It holds no request
// data, only the factory and the route, so sharing it between requests is safe.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    if (url.pathname === "/") {
      return new Response("learn-mcp-step-02 is running. The MCP endpoint is /mcp.\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
