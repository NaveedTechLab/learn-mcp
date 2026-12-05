import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// ⚠️ A DELIBERATELY BAD tool, kept only for comparison with tools.ts.
// It is NOT registered on the server (index.ts never calls this function),
// so no model ever sees it. TOOL-DESIGN.md explains what is wrong with it.

export function registerBadTools(server: McpServer, notes: KVNamespace): void {
  server.registerTool(
    // Vague name: nothing tells the model (or a client's tool search) that
    // this is about customer notes, or which of four actions it does.
    "handle",
    {
      // No title, no description: the model has to guess what it is for.
      // Loose schema: any string for "op", any value for "data", nothing
      // required, no length limits, no enum of allowed actions.
      inputSchema: z.object({
        op: z.string().optional(),
        data: z.unknown().optional(),
      }),
      // No outputSchema and no annotations: the host cannot tell that "op"
      // may delete data, so it treats a delete exactly like a read.
    },
    async ({ op, data }) => {
      const key = String(data);
      if (op === "del") {
        await notes.delete(key);
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (op === "add") {
        await notes.put(String(Date.now()), JSON.stringify(data));
        return { content: [{ type: "text", text: "ok" }] };
      }
      const value = await notes.get(key);
      // Opaque failure: "ERR" tells the model nothing about what to do next.
      return { content: [{ type: "text", text: value ?? "ERR" }] };
    },
  );
}
