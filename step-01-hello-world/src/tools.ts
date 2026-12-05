import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Tool names, descriptions and schemas are prompts: the model reads them to
// decide which tool to call, so they say plainly what each tool does and when.

const greetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("The name of the person to greet, for example \"Ayesha\"."),
});

const greetOutput = z.object({
  greeting: z.string().describe("The greeting text."),
});

const getTimeInput = z.object({
  timezone: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "An IANA time zone name such as \"Asia/Karachi\" or \"Europe/London\". Leave it out for UTC.",
    ),
});

const getTimeOutput = z.object({
  timezone: z.string().describe("The IANA time zone used."),
  iso: z.string().describe("The current instant in ISO 8601 (UTC)."),
  local: z.string().describe("The current date and time in that time zone, human readable."),
});

/** Registers this step's tools on a server. Called once per request by the factory. */
export function registerTools(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Say hello to a person by name. Use this when the user asks you to greet or welcome someone. Not for questions about the time.",
      inputSchema: greetInput,
      outputSchema: greetOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const structured = { greeting: `Hello, ${name}! Welcome to Stockroom's MCP server.` };
      return {
        content: [{ type: "text", text: structured.greeting }],
        structuredContent: structured,
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time, optionally in a given IANA time zone (for example \"Asia/Karachi\" for Lahore or Karachi). Use this when the user asks what time or date it is anywhere.",
      inputSchema: getTimeInput,
      outputSchema: getTimeOutput,
      // Not idempotent: the answer changes every time it is called.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();
      let local: string;
      try {
        local = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // A clear, recoverable error the model can fix by retrying with a valid zone.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA time zone. Try a name like "Asia/Karachi", "America/New_York" or "UTC".`,
            },
          ],
        };
      }
      const structured = { timezone: zone, iso: now.toISOString(), local };
      return {
        content: [{ type: "text", text: `It is ${local} (${zone}).` }],
        structuredContent: structured,
      };
    },
  );
}
