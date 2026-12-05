import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

// Under the 2026-07-28 spec there is no initialize handshake: every request
// carries its protocol version, client info and capabilities in params._meta,
// and the matching MCP-Protocol-Version and Mcp-Method headers (plus Mcp-Name
// for a tools/call, so gateways can route without reading the body).
let nextId = 1;
async function rpc(method: string, params: Record<string, unknown>, mcpName?: string) {
  const body = {
    jsonrpc: "2.0",
    id: nextId++,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (mcpName) headers["mcp-name"] = mcpName;
  const response = await exports.default.fetch("https://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await response.text();
  // Show the server's own error text if the request is refused.
  expect(response.status, text).toBe(200);
  return parseRpc(text);
}

const callTool = (name: string, args: Record<string, unknown>) => rpc("tools/call", { name, arguments: args }, name);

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

describe("learn-mcp-step-02 notes tools", () => {
  it("lists the four notes tools with the right annotations", async () => {
    const reply = await rpc("tools/list", {});
    const tools = reply.result.tools as Array<{ name: string; annotations: Record<string, boolean>; outputSchema?: unknown }>;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    expect(Object.keys(byName).sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);
    expect(byName.list_notes.annotations.readOnlyHint).toBe(true);
    expect(byName.get_note.annotations.readOnlyHint).toBe(true);
    expect(byName.create_note.annotations.readOnlyHint).toBe(false);
    expect(byName.delete_note.annotations.destructiveHint).toBe(true);
    for (const tool of tools) expect(tool.outputSchema).toBeDefined();
  });

  it("creates, reads, lists and deletes a note", async () => {
    const created = await callTool("create_note", {
      customer: "Karachi Foods",
      text: "Called Ali, wants a price list on Friday.",
      type: "call",
    });
    expect(created.result.isError).toBeFalsy();
    const id: string = created.result.structuredContent.note.id;
    expect(id).toMatch(/^[0-9a-z]{9}-[0-9a-f]{8}$/);

    const got = await callTool("get_note", { id });
    expect(got.result.structuredContent.note.text).toBe("Called Ali, wants a price list on Friday.");

    const listed = await callTool("list_notes", {});
    const ids = listed.result.structuredContent.notes.map((n: { id: string }) => n.id);
    expect(ids).toContain(id);

    const deleted = await callTool("delete_note", { id });
    expect(deleted.result.structuredContent.deletedId).toBe(id);

    // Deleted means gone: a second read is a recoverable "not found" error.
    const again = await callTool("get_note", { id });
    expect(again.result.isError).toBe(true);
    expect(again.result.content[0].text).toContain("list_notes");
  });

  it("lists newest first and pages with a cursor", async () => {
    const first = await callTool("create_note", { customer: "Lahore Traders", text: "Older note." });
    // Different milliseconds, so the reversed-timestamp ids sort apart.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await callTool("create_note", { customer: "Lahore Traders", text: "Newer note." });

    const page1 = await callTool("list_notes", { limit: 1 });
    expect(page1.result.structuredContent.notes).toHaveLength(1);
    expect(page1.result.structuredContent.notes[0].id).toBe(second.result.structuredContent.note.id);
    expect(page1.result.structuredContent.nextCursor).toBeTypeOf("string");

    const page2 = await callTool("list_notes", { limit: 1, cursor: page1.result.structuredContent.nextCursor });
    expect(page2.result.structuredContent.notes[0].id).toBe(first.result.structuredContent.note.id);
  });

  it("returns a recoverable error when a note does not exist", async () => {
    const reply = await callTool("delete_note", { id: "000000000-00000000" });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("No note has the id");
  });

  it("rejects invalid input before touching storage", async () => {
    const empty = await callTool("create_note", { customer: "", text: "Something." });
    expect(empty.result?.isError ?? Boolean(empty.error)).toBe(true);

    const badType = await callTool("create_note", { customer: "Karachi Foods", text: "Hi.", type: "party" });
    expect(badType.result?.isError ?? Boolean(badType.error)).toBe(true);

    const badId = await callTool("get_note", { id: "not-an-id" });
    expect(badId.result?.isError ?? Boolean(badId.error)).toBe(true);
  });
});
