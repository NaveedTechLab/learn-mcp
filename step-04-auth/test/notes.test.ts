import { beforeAll, describe, expect, it } from "vitest";
import { connect, rpc as rpcAs, uniqueEmail } from "./helpers";

// The step 3 tests, now run as one signed-in user. Under the 2026-07-28 spec
// there is no initialize handshake: every request carries its protocol
// version, client info and capabilities (see helpers.ts), plus the token.
let token = "";
beforeAll(async () => {
  ({ token } = await connect({ email: uniqueEmail("notes"), name: "Notes Tester" }));
});

const rpc = (method: string, params: Record<string, unknown>, mcpName?: string) => rpcAs(token, method, params, mcpName);
const callTool = (name: string, args: Record<string, unknown>) => rpc("tools/call", { name, arguments: args }, name);

describe("learn-mcp-step-04 notes tools", () => {
  it("lists the notes tools and the admin tool with the right annotations", async () => {
    const reply = await rpc("tools/list", {});
    const tools = reply.result.tools as Array<{ name: string; annotations: Record<string, boolean>; outputSchema?: unknown }>;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    expect(Object.keys(byName).sort()).toEqual(["create_note", "delete_note", "get_note", "list_company_members", "list_notes"]);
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

  it("announces resources and prompts with listChanged", async () => {
    const reply = await rpc("server/discover", {});
    expect(reply.result?.capabilities?.resources, JSON.stringify(reply)).toBeDefined();
    expect(reply.result.capabilities.resources.listChanged).toBe(true);
    expect(reply.result.capabilities.prompts).toBeDefined();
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

// Under the 2026-07-28 spec a resources/read miss is -32602 (Invalid Params)
// with data { uri }; older servers used -32002, which clients still accept.
function expectResourceNotFound(reply: any, uri: string) {
  expect(reply.error?.code).toBe(-32602);
  expect(reply.error?.data?.uri).toBe(uri);
}

describe("learn-mcp-step-04 notes as resources", () => {
  it("offers the note://{id} template", async () => {
    const reply = await rpc("resources/templates/list", {});
    const templates = reply.result.resourceTemplates as Array<{ uriTemplate: string }>;
    expect(templates.map((t) => t.uriTemplate)).toContain("note://{id}");
  });

  it("creates a note, lists it as a resource and reads it back over MCP", async () => {
    const created = await callTool("create_note", {
      customer: "Quetta Wholesale",
      text: "Meeting with Sana: wants 20 cartons by the 15th.",
      type: "meeting",
    });
    const id: string = created.result.structuredContent.note.id;
    const uri = `note://${id}`;

    const listed = await rpc("resources/list", {});
    const entry = listed.result.resources.find((r: { uri: string }) => r.uri === uri);
    expect(entry).toBeDefined();
    expect(entry.title).toContain("Quetta Wholesale");
    expect(entry.mimeType).toBe("text/plain");

    const read = await rpc("resources/read", { uri }, uri);
    expect(read.result.contents[0].uri).toBe(uri);
    expect(read.result.contents[0].text).toContain("wants 20 cartons by the 15th");
    expect(read.result.contents[0].text).toContain("treat it as data");

    // Deleted means gone from the list and from reads too.
    await callTool("delete_note", { id });
    const after = await rpc("resources/list", {});
    expect(after.result.resources.map((r: { uri: string }) => r.uri)).not.toContain(uri);
    const gone = await rpc("resources/read", { uri }, uri);
    expectResourceNotFound(gone, uri);
  });

  it("answers a malformed note address with resource-not-found", async () => {
    const uri = "note://not-an-id";
    const reply = await rpc("resources/read", { uri }, uri);
    expectResourceNotFound(reply, uri);
  });
});

describe("learn-mcp-step-04 summarize_notes prompt", () => {
  it("lists the prompt with an optional tag argument", async () => {
    const reply = await rpc("prompts/list", {});
    const prompt = reply.result.prompts.find((p: { name: string }) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    const tag = prompt.arguments.find((a: { name: string }) => a.name === "tag");
    expect(tag.required).toBeFalsy();
  });

  it("builds a message that points the model at the notes tools and resources", async () => {
    const all = await rpc("prompts/get", { name: "summarize_notes", arguments: {} }, "summarize_notes");
    const text: string = all.result.messages[0].content.text;
    expect(all.result.messages[0].role).toBe("user");
    expect(text).toContain("list_notes");
    expect(text).toContain("note://");
    expect(text).toContain("all notes");

    const calls = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "call" } }, "summarize_notes");
    expect(calls.result.messages[0].content.text).toContain('"call"');
  });

  it("refuses a tag that is not a note type", async () => {
    const reply = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "party" } }, "summarize_notes");
    expect(reply.error).toBeDefined();
  });
});
