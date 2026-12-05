import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerPrompts } from "./prompts";
import { registerResources } from "./resources";
import { registerTools } from "./tools";

// The factory runs on EVERY request and builds a fresh McpServer for it.
// Nothing about a request lives in module scope, so concurrent requests
// never share state, and any copy of the Worker can answer any request.
// The notes themselves live in Workers KV (env.NOTES), which every copy can read.
// `env` from "cloudflare:workers" holds bindings only (no request data), so
// reading it inside the factory is safe.
//
// The same notes are offered all three ways:
//   tools     (model-controlled):   list_notes, get_note, create_note, delete_note
//   resources (app/user-controlled): note://{id}
//   prompts   (user-controlled):    summarize_notes
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "1.0.0" });
  registerTools(server, env.NOTES, notesChanged);
  registerResources(server, env.NOTES);
  registerPrompts(server);
  return server;
}

// The handler is created ONCE, when the Worker starts. It holds no request
// data, only the factory, the route and its in-memory notification bus, so
// sharing it between requests is safe.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

// After a note is created or deleted, tell clients the note:// list changed.
// The handler's bus lives in THIS copy of the Worker only, so the notice
// reaches clients whose subscriptions/listen stream is open on this same copy.
// Other clients still see new notes the next time they call resources/list,
// which is enough here; step 15 (Events) covers delivery across copies.
function notesChanged(): void {
  mcpHandler.notify.resourcesChanged();
}

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    if (url.pathname === "/") {
      return new Response("learn-mcp-step-03 is running. The MCP endpoint is /mcp.\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
