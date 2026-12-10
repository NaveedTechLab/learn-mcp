// npm run evals                    both parts: choice-only (30 prompts), then the connector run
// npm run evals -- --choice-only   only part 1
// npm run evals -- --connector-only only part 2
// npm run evals -- --only e01,e04  just these prompts
// npm run evals:gate               step 18: the CI release gate (env from CI secrets, no .env);
//                                  exits 1 if the pass rate is below evals/release-gate.json
//
// Step 17's automated eval (book lesson 17.6): does the MODEL choose the right
// tool, with the right arguments, from our descriptions? Ordinary tests can't
// tell: a reworded description can pass every test and still make Claude pick
// another tool.
//
//   Part 1, CHOICE-ONLY. Reads the tool definitions from the staging server's
//   tools/list, sends each prompt to the Claude API with them, and records
//   the FIRST tool_use block Claude returns (name and input). Nothing runs:
//   our code never answers the tool call. Safe for write tools.
//
//   Part 2, MCP CONNECTOR. The prompts marked connector: true, with the
//   staging server attached through the Claude API's MCP connector, which
//   really calls the server. Only READ-ONLY tools are enabled (an allowlist
//   built from tools/list annotations), so nothing is changed. The connector
//   returns no widgets: widgets are checked in the manual pass.
//
// Needs, in the git-ignored .env (typed there by you, never pasted in chat):
//   ANTHROPIC_API_KEY   a Claude API key (each full run costs a little; the summary prints the tokens)
//   EVAL_SERVER_URL     https://learn-mcp-step-19.<you>.workers.dev (no /mcp)
//   EVAL_EMAIL, EVAL_PASSWORD   a Stockroom account on that server (an admin, so list_audit_log works)
//   EVAL_COMPANY_ID     only if that account is in several companies
// Optional: EVAL_MODEL (default claude-opus-5-5).
//
// Writes evals/results/automated-<date>.md. Prints no key, password or token.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { getAccessToken } from "./eval-auth.ts";
import { type ChoiceResult, type EvalPrompt, type EvalSet, type ListedTool, readOnlyToolNames, resultsTable, scoreChoice, tally, toClaudeTools } from "./evals-lib.ts";

const ROOT = path.join(import.meta.dirname, "..");
const MODEL = process.env.EVAL_MODEL || "claude-opus-5-5";
const SERVER_NAME = "stockroom";
const PROTOCOL_VERSION = "2026-07-28";
const TODAY = new Date().toISOString().slice(0, 10);
// The same system prompt for every request, so the tools and this text are
// cached after the first call (cheaper reruns). Today's date lets the model
// read "this year".
const SYSTEM = `You are the sales assistant of a Stockroom customer, connected to the company's Stockroom server. Use its tools to answer the user's request. Today is ${TODAY}.`;
// If Claude declines a request (stop_reason "refusal"), the API re-runs it on
// a fallback model; the results table records which model answered.
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const MCP_BETA = "mcp-client-2025-11-20";

function required(name: string): string {
  const value = process.env[name];
  if (!value || value.startsWith("replace-")) {
    console.error(`${name} is not set in .env (see .env.example).`);
    process.exit(1);
  }
  return value;
}

function args(): { choice: boolean; connector: boolean; only: Set<string> | null; gate: boolean } {
  const argv = process.argv.slice(2);
  const onlyArg = argv.find((a) => a.startsWith("--only="))?.slice(7) ?? (argv.includes("--only") ? argv[argv.indexOf("--only") + 1] : undefined);
  return {
    choice: !argv.includes("--connector-only"),
    connector: !argv.includes("--choice-only"),
    only: onlyArg ? new Set(onlyArg.split(",").map((s) => s.trim())) : null,
    gate: argv.includes("--gate"),
  };
}

/** tools/list from the staging server, as a real client asks for it (2026-07-28: no handshake). */
async function listTools(base: string, token: string): Promise<ListedTool[]> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION, "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`tools/list failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  const json = text.trim().startsWith("{") ? text : (text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).find((l) => l.includes('"result"')) ?? "{}");
  const body = JSON.parse(json) as { result?: { tools?: ListedTool[] } };
  if (!body.result?.tools?.length) throw new Error("tools/list returned no tools.");
  return body.result.tools;
}

interface Usage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}
const usage: Usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
function addUsage(u: Anthropic.Beta.BetaUsage): void {
  usage.input += u.input_tokens;
  usage.cacheRead += u.cache_read_input_tokens ?? 0;
  usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
  usage.output += u.output_tokens;
}

/** Part 1: which tool does Claude choose, given only the tool definitions? */
async function choiceOnly(client: Anthropic, prompts: EvalPrompt[], tools: ListedTool[]): Promise<ChoiceResult[]> {
  const definitions = toClaudeTools(tools);
  // A cache breakpoint on the last tool: every prompt shares the same tools.
  const claudeTools = definitions.map((t, i) => (i === definitions.length - 1 ? { ...t, cache_control: { type: "ephemeral" as const } } : t));
  const results: ChoiceResult[] = [];
  for (const p of prompts) {
    try {
      const response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 4096,
        betas: [FALLBACK_BETA],
        fallbacks: "default",
        output_config: { effort: "medium" },
        system: SYSTEM,
        tools: claudeTools,
        tool_choice: { type: "auto" },
        messages: [{ role: "user", content: p.prompt }],
      });
      addUsage(response.usage);
      if (response.stop_reason === "refusal") {
        results.push({ id: p.id, tool: null, args: null, verdict: "error", note: "refused" });
        continue;
      }
      // Read the structured tool_use block, never the text.
      const call = response.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      const result = scoreChoice(p, call?.name ?? null, (call?.input as Record<string, unknown> | undefined) ?? null);
      if (response.model !== MODEL) result.note = `${result.note} (answered by ${response.model})`.trim();
      results.push(result);
    } catch (error) {
      results.push({ id: p.id, tool: null, args: null, verdict: "error", note: error instanceof Anthropic.APIError ? `API ${error.status}` : (error as Error).message.slice(0, 80) });
    }
    process.stdout.write(`  ${p.id} ${results[results.length - 1].verdict}\n`);
  }
  return results;
}

/** Part 2: the real server, through the MCP connector, read-only tools only. */
async function connectorRun(client: Anthropic, prompts: EvalPrompt[], tools: ListedTool[], base: string, token: string): Promise<ChoiceResult[]> {
  const allowed = readOnlyToolNames(tools);
  const results: ChoiceResult[] = [];
  for (const p of prompts) {
    try {
      const response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 8192,
        betas: [MCP_BETA, FALLBACK_BETA],
        fallbacks: "default",
        output_config: { effort: "medium" },
        system: SYSTEM,
        // The server and its token; the connector calls /mcp with it.
        mcp_servers: [{ type: "url", url: `${base}/mcp`, name: SERVER_NAME, authorization_token: token }],
        // Allowlist: every tool off, then only the read-only ones on.
        tools: [
          {
            type: "mcp_toolset",
            mcp_server_name: SERVER_NAME,
            default_config: { enabled: false },
            configs: Object.fromEntries(allowed.map((name) => [name, { enabled: true }])),
            cache_control: { type: "ephemeral" },
          },
        ],
        messages: [{ role: "user", content: p.prompt }],
      });
      addUsage(response.usage);
      if (response.stop_reason === "refusal") {
        results.push({ id: p.id, tool: null, args: null, verdict: "error", note: "refused" });
        continue;
      }
      const call = response.content.find((b): b is Anthropic.Beta.BetaMCPToolUseBlock => b.type === "mcp_tool_use");
      const result = scoreChoice(p, call?.name ?? null, (call?.input as Record<string, unknown> | undefined) ?? null);
      // Did the server's answer come back as an error? (Then the run is not a pass.)
      const answer = call && response.content.find((b): b is Anthropic.Beta.BetaMCPToolResultBlock => b.type === "mcp_tool_result" && b.tool_use_id === call.id);
      if (answer?.is_error && result.verdict === "pass") {
        result.verdict = "error";
        result.note = `the server answered with an error: ${(typeof answer.content === "string" ? answer.content : answer.content.map((c) => c.text).join(" ")).slice(0, 80)}`;
      } else if (call && !answer) {
        result.note = `${result.note} (no tool result in the response)`.trim();
      }
      results.push(result);
    } catch (error) {
      results.push({ id: p.id, tool: null, args: null, verdict: "error", note: error instanceof Anthropic.APIError ? `API ${error.status}: ${error.message.slice(0, 80)}` : (error as Error).message.slice(0, 80) });
    }
    process.stdout.write(`  ${p.id} ${results[results.length - 1].verdict}\n`);
  }
  return results;
}

function summary(name: string, results: ChoiceResult[]): string {
  const t = tally(results);
  return `${name}: ${t.pass} pass, ${t.overlap} overlap, ${t.wrong_args} wrong arguments, ${t.fail} wrong tool, ${t.no_tool} no tool, ${t.error} error (of ${results.length}).`;
}

async function main(): Promise<void> {
  const options = args();
  if (!required("ANTHROPIC_API_KEY").startsWith("sk-ant-")) {
    console.error("ANTHROPIC_API_KEY in .env does not look like a Claude API key (they start with sk-ant-). Create one in the Claude Console > API keys.");
    process.exit(1);
  }
  const base = required("EVAL_SERVER_URL").replace(/\/+$/, "").replace(/\/mcp$/, "");
  // Step 19: --set=dashboard runs the dashboard set (evals/dashboard-intents.json).
  const setFile = process.argv.includes("--set=dashboard") ? "dashboard-intents.json" : "tool-choice.json";
  const set = JSON.parse(readFileSync(path.join(ROOT, "evals", setFile), "utf8")) as EvalSet;
  const chosen = set.prompts.filter((p) => !options.only || options.only.has(p.id));

  console.log(`Signing in to ${base} as the eval user ...`);
  const token = await getAccessToken(base, { email: required("EVAL_EMAIL"), password: required("EVAL_PASSWORD"), companyId: process.env.EVAL_COMPANY_ID || undefined });
  const tools = await listTools(base, token);
  console.log(`tools/list: ${tools.length} tools (${readOnlyToolNames(tools).length} read-only). Model: ${MODEL}.`);

  // The key from .env, sent ONLY to Anthropic's API. The base URL is set here
  // on purpose: an ANTHROPIC_BASE_URL in your shell (some tools set one)
  // would otherwise send the key somewhere else.
  const client = new Anthropic({ apiKey: required("ANTHROPIC_API_KEY"), baseURL: "https://api.anthropic.com" });
  const sections: string[] = [];
  const lines: string[] = [];
  // Step 18: the release gate counts pass + overlap (a tool that also answers) over every prompt run.
  const gated: ChoiceResult[] = [];

  if (options.choice) {
    console.log(`Part 1, choice-only: ${chosen.length} prompt(s)`);
    const results = await choiceOnly(client, chosen, tools);
    gated.push(...results);
    lines.push(summary("Choice-only", results));
    sections.push(`## Part 1: choice-only (tools from tools/list, nothing runs)\n\n${summary("Choice-only", results)}\n\n${resultsTable(set, results)}`);
  }
  if (options.connector) {
    const viaConnector = chosen.filter((p) => p.connector);
    console.log(`Part 2, MCP connector (read-only tools only): ${viaConnector.length} prompt(s)`);
    const results = await connectorRun(client, viaConnector, tools, base, token);
    gated.push(...results);
    lines.push(summary("MCP connector", results));
    sections.push(`## Part 2: through the MCP connector (read-only tools, the server really runs them)\n\n${summary("MCP connector", results)}\n\n${resultsTable(set, results)}`);
  }

  const tokens = `Tokens: ${usage.input} input, ${usage.cacheRead} cache read, ${usage.cacheWrite} cache write, ${usage.output} output.`;
  const report = [
    `# Automated eval run, ${TODAY}`,
    "",
    `Server: ${base}/mcp. Model: ${MODEL}, effort medium, server-side fallback on refusal. ${tokens}`,
    "",
    "Verdicts: pass = the expected tool with the expected arguments; overlap = another tool that also answers (see also_ok); wrong_args = the right tool, an argument wrong or missing; fail = a wrong tool; no_tool = answered without a tool; error = an API or server error, or a refusal.",
    "",
    ...sections.flatMap((s) => [s, ""]),
  ].join("\n");
  const dir = path.join(ROOT, "evals", "results");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `automated-${TODAY}.md`);
  writeFileSync(file, report);
  for (const line of lines) console.log(line);
  console.log(tokens);
  console.log(`Wrote ${path.relative(ROOT, file)}`);

  if (options.gate) {
    // Step 18: block the production release when tool choice gets worse.
    // The floor lives in a committed file, so lowering it is a reviewed change.
    const { min_pass_rate } = JSON.parse(readFileSync(path.join(ROOT, "evals", "release-gate.json"), "utf8")) as { min_pass_rate: number };
    const t = tally(gated);
    const rate = gated.length ? (t.pass + t.overlap) / gated.length : 0;
    console.log(`Release gate: ${(rate * 100).toFixed(1)}% pass or overlap (floor ${(min_pass_rate * 100).toFixed(0)}%).`);
    if (rate < min_pass_rate) {
      console.error("Release gate FAILED: tool choice dropped below the floor. Do not release to production.");
      process.exit(1);
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
