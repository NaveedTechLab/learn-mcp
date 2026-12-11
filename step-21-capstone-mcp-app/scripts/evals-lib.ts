// The pure part of `npm run evals`: the eval set's shape, how a model's choice
// is scored, and the results table. No network and no Node APIs, so the
// tests (test/evals-set.test.ts) can run it inside the Workers runtime.

export interface EvalPrompt {
  id: string;
  persona: "manager" | "staff";
  prompt: string;
  /** The tool the model should choose. */
  expect_tool: string;
  /** A subset of the arguments: each key must be there with this value ("*" = any value). */
  expect_args: Record<string, unknown>;
  /** Other tools that also answer the request: scored "overlap", the input to the tool-set review. */
  also_ok: string[];
  /** The ui:// widget the client should show with the result, or null. Checked in the manual pass. */
  widget: string | null;
  /** Also run through the MCP connector (read-only tools only). */
  connector: boolean;
  /** Step 19: dashboard panels that must be among the ones chosen (show_inventory_dashboard only). */
  expect_panels?: string[];
}

export interface EvalSet {
  about: string;
  prompts: EvalPrompt[];
}

/** One tool as tools/list returns it (only the fields the eval uses). */
export interface ListedTool {
  name: string;
  description?: string;
  inputSchema: { type: "object"; properties?: Record<string, unknown>; required?: string[]; [key: string]: unknown };
  annotations?: { readOnlyHint?: boolean; [key: string]: unknown };
  _meta?: { ui?: { resourceUri?: string }; [key: string]: unknown };
}

export type Verdict = "pass" | "overlap" | "wrong_args" | "fail" | "no_tool" | "error";

export interface ChoiceResult {
  id: string;
  tool: string | null;
  args: Record<string, unknown> | null;
  verdict: Verdict;
  /** Why it is not a pass, in a few words. */
  note: string;
}

/** Compares one expected value with what the model sent: "*" matches anything present; strings ignore case and spaces at the ends. */
export function valueMatches(expected: unknown, actual: unknown): boolean {
  if (expected === "*") return actual !== undefined && actual !== null && actual !== "";
  if (typeof expected === "string") return typeof actual === "string" && actual.trim().toLowerCase() === expected.trim().toLowerCase();
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.length === actual.length && expected.every((item, i) => valueMatches(item, actual[i]));
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
    return Object.entries(expected as Record<string, unknown>).every(([k, v]) => valueMatches(v, (actual as Record<string, unknown>)[k]));
  }
  return expected === actual;
}

/** The keys of expect_args the model got wrong or left out (empty = all match). */
export function argMismatches(expected: Record<string, unknown>, actual: Record<string, unknown>): string[] {
  return Object.entries(expected)
    .filter(([key, value]) => !valueMatches(value, actual[key]))
    .map(([key]) => key);
}

/** Scores the FIRST tool the model chose for a prompt. */
export function scoreChoice(prompt: EvalPrompt, tool: string | null, args: Record<string, unknown> | null): ChoiceResult {
  const base = { id: prompt.id, tool, args };
  if (!tool) return { ...base, verdict: "no_tool", note: "answered without a tool" };
  if (tool === prompt.expect_tool) {
    const wrong = argMismatches(prompt.expect_args, args ?? {});
    // Step 19: every expected dashboard panel must be among the ones chosen (order and extras are fine).
    const chosen = Array.isArray(args?.panels) ? (args.panels as unknown[]) : [];
    if (prompt.expect_panels?.some((p) => !chosen.includes(p))) wrong.push("panels");
    return wrong.length ? { ...base, verdict: "wrong_args", note: `arguments: ${wrong.join(", ")}` } : { ...base, verdict: "pass", note: "" };
  }
  if (prompt.also_ok.includes(tool)) return { ...base, verdict: "overlap", note: `chose ${tool}, expected ${prompt.expect_tool}` };
  return { ...base, verdict: "fail", note: `chose ${tool}, expected ${prompt.expect_tool}` };
}

/** tools/list's tools as Claude API tool definitions (name, description, JSON Schema). */
export function toClaudeTools(tools: ListedTool[]): Array<{ name: string; description: string; input_schema: ListedTool["inputSchema"] }> {
  return tools.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema }));
}

/** The read-only tools: the only ones the connector run may call. */
export function readOnlyToolNames(tools: ListedTool[]): string[] {
  return tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
}

/** Counts per verdict, for the summary line and the CI-style check. */
export function tally(results: ChoiceResult[]): Record<Verdict, number> {
  const counts: Record<Verdict, number> = { pass: 0, overlap: 0, wrong_args: 0, fail: 0, no_tool: 0, error: 0 };
  for (const r of results) counts[r.verdict] += 1;
  return counts;
}

const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");

/** A Markdown results table, one row per prompt. */
export function resultsTable(set: EvalSet, results: ChoiceResult[]): string {
  const byId = new Map(results.map((r) => [r.id, r]));
  const rows = set.prompts
    .filter((p) => byId.has(p.id))
    .map((p) => {
      const r = byId.get(p.id) as ChoiceResult;
      return `| ${p.id} | ${p.persona} | ${cell(p.prompt.split("\n")[0])} | \`${p.expect_tool}\` | ${r.tool ? `\`${r.tool}\`` : "(none)"} | ${r.verdict} | ${cell(r.note)} |`;
    });
  return ["| Id | Who | Prompt | Expected | Chosen | Result | Note |", "| --- | --- | --- | --- | --- | --- | --- |", ...rows].join("\n");
}
