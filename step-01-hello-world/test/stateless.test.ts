import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

// Under the 2026-07-28 spec there is no initialize handshake: every request
// carries its protocol version, client info and capabilities in params._meta,
// and the matching MCP-Protocol-Version, Mcp-Method and Mcp-Name headers.
async function callTool(name: string, args: Record<string, unknown>, id: number) {
  const body = {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: {
      name,
      arguments: args,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };
  const response = await exports.default.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      // The spec also wants the tool name in a header, so gateways can route
      // without reading the body; the server checks it matches params.name.
      "mcp-name": name,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  // Show the server's own error text if the request is refused.
  expect(response.status, text).toBe(200);
  return parseRpc(text);
}

// The server may answer as plain JSON or as a short SSE stream; accept both.
// Returns `any` on purpose: this is a test helper reading arbitrary JSON-RPC
// replies, and the assertions below check the shape at run time.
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

describe("learn-mcp-step-01", () => {
  it("keeps 20 concurrent greet calls separate", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User${i}`);
    const replies = await Promise.all(names.map((name, i) => callTool("greet", { name }, i + 1)));

    replies.forEach((reply, i) => {
      // Each reply answers its own request ID and greets its own name, nobody else's.
      expect(reply.id).toBe(i + 1);
      expect(reply.result.structuredContent.greeting).toContain(`Hello, ${names[i]}!`);
      for (const other of names) {
        if (other !== names[i]) {
          expect(reply.result.structuredContent.greeting).not.toContain(`${other}!`);
        }
      }
    });
  });

  it("returns the time in a given time zone", async () => {
    const reply = await callTool("get_time", { timezone: "Asia/Karachi" }, 100);
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.structuredContent.timezone).toBe("Asia/Karachi");
  });

  it("returns a recoverable error for an unknown time zone", async () => {
    const reply = await callTool("get_time", { timezone: "Mars/Olympus" }, 101);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("not a valid IANA time zone");
  });
});
