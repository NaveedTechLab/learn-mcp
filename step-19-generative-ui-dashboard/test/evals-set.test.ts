import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { argMismatches, type ListedTool, readOnlyToolNames, resultsTable, scoreChoice, tally, toClaudeTools, valueMatches } from "../scripts/evals-lib";
import { connect, rpc, uniqueEmail } from "./helpers";

// ---------------------------------------------------------------------------
// Step 17: the eval set (evals/tool-choice.json) must stay in step with the
// server. A tool renamed or removed, an argument renamed, a widget moved or a
// read-only tool turned into a write tool fails HERE, in CI, without a model
// or an API key. Whether the MODEL still chooses well is what `npm run evals`
// measures; this only keeps the questions valid.
// ---------------------------------------------------------------------------

const set = env.TEST_TOOL_CHOICE_EVAL;
let tools: Map<string, ListedTool>;

beforeAll(async () => {
  // An admin sees every tool (tools/list is the same for every company).
  const admin = await connect({ email: uniqueEmail("evals"), name: "Evals Admin" });
  const reply = await rpc(admin.token, "tools/list");
  tools = new Map((reply.result.tools as ListedTool[]).map((t) => [t.name, t]));
});

describe("the eval set", () => {
  it("has 30 prompts with unique ids, from both personas", () => {
    expect(set.prompts).toHaveLength(30);
    expect(new Set(set.prompts.map((p) => p.id)).size).toBe(30);
    expect(new Set(set.prompts.map((p) => p.persona))).toEqual(new Set(["manager", "staff"]));
  });

  it("names only tools the server lists", () => {
    for (const p of set.prompts) {
      for (const name of [p.expect_tool, ...p.also_ok]) expect(tools.has(name), `${p.id}: no tool named ${name}`).toBe(true);
    }
  });

  it("expects only arguments the tool's input schema has", () => {
    for (const p of set.prompts) {
      const properties = Object.keys(tools.get(p.expect_tool)?.inputSchema.properties ?? {});
      for (const key of Object.keys(p.expect_args)) expect(properties, `${p.id}: ${p.expect_tool} has no argument ${key}`).toContain(key);
    }
  });

  it("expects the widget the tool really points to", () => {
    for (const p of set.prompts) {
      const uri = tools.get(p.expect_tool)?._meta?.ui?.resourceUri ?? null;
      expect(p.widget, `${p.id}: ${p.expect_tool}'s widget`).toBe(uri);
    }
  });

  it("sends only read-only tools through the MCP connector, so the automated run changes nothing", () => {
    const readOnly = new Set(readOnlyToolNames([...tools.values()]));
    const viaConnector = set.prompts.filter((p) => p.connector);
    expect(viaConnector.length).toBeGreaterThanOrEqual(8);
    for (const p of viaConnector) {
      for (const name of [p.expect_tool, ...p.also_ok]) expect(readOnly.has(name), `${p.id}: ${name} is not read-only`).toBe(true);
    }
  });

  it("covers every widget and both write and read tools", () => {
    const widgets = new Set(set.prompts.map((p) => p.widget).filter(Boolean));
    expect(widgets.size).toBe(4);
    const readOnly = new Set(readOnlyToolNames([...tools.values()]));
    expect(set.prompts.some((p) => !readOnly.has(p.expect_tool))).toBe(true);
    expect(set.prompts.some((p) => readOnly.has(p.expect_tool))).toBe(true);
  });

  it("turns tools/list into Claude API tool definitions with a JSON Schema each", () => {
    const defs = toClaudeTools([...tools.values()]);
    expect(defs.length).toBe(tools.size);
    for (const d of defs) {
      expect(d.input_schema.type).toBe("object");
      expect(d.description.length, `${d.name} has no description`).toBeGreaterThan(20);
    }
  });
});

describe("scoring a model's choice", () => {
  const prompt = set.prompts.find((p) => p.id === "e02");
  if (!prompt) throw new Error("e02 is missing from the eval set");

  it("pass: the expected tool with the expected arguments (extra arguments are fine)", () => {
    expect(scoreChoice(prompt, "get_sales_summary", { group_by: "Product", limit: 5, from: "2026-01-01" }).verdict).toBe("pass");
  });

  it("wrong_args: the right tool, an argument wrong or missing", () => {
    const r = scoreChoice(prompt, "get_sales_summary", { group_by: "customer" });
    expect(r.verdict).toBe("wrong_args");
    expect(r.note).toContain("group_by");
    expect(r.note).toContain("limit");
  });

  it("overlap: another tool that also answers; fail: any other tool; no_tool: none", () => {
    expect(scoreChoice(prompt, "answer_business_question", { question: "top_products" }).verdict).toBe("overlap");
    expect(scoreChoice(prompt, "list_orders", {}).verdict).toBe("fail");
    expect(scoreChoice(prompt, null, null).verdict).toBe("no_tool");
  });

  it("compares values: * means present, strings ignore case, arrays and objects compare inside", () => {
    expect(valueMatches("*", "x")).toBe(true);
    expect(valueMatches("*", "")).toBe(false);
    expect(valueMatches("*", undefined)).toBe(false);
    expect(valueMatches("Cricket Bat", " cricket bat ")).toBe(true);
    expect(valueMatches([{ product: "Cricket Bat", quantity: 3 }], [{ product: "cricket bat", quantity: 3 }])).toBe(true);
    expect(valueMatches([{ product: "Cricket Bat", quantity: 3 }], [{ product: "cricket bat", quantity: 2 }])).toBe(false);
    expect(valueMatches(5, "5")).toBe(false);
    expect(argMismatches({ a: 1, b: "*" }, { a: 1 })).toEqual(["b"]);
  });

  it("counts verdicts and writes a table row per prompt", () => {
    const results = [scoreChoice(prompt, "get_sales_summary", { group_by: "product", limit: 5 }), scoreChoice(prompt, "list_orders", {})];
    expect(tally(results)).toMatchObject({ pass: 1, fail: 1, overlap: 0 });
    const table = resultsTable({ about: "", prompts: [prompt] }, results.slice(0, 1));
    expect(table.split("\n")).toHaveLength(3);
    expect(table).toContain("| e02 |");
  });
});
