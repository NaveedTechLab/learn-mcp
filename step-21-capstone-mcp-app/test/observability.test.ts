import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseUnavailableError } from "../src/db";
import { TenantPlacementError } from "../src/tenant-databases";
import { annotateSpan, currentTraceId, errorType, withSpan } from "../src/telemetry";
import { callTool, connect, type Connection, seedCompany, uniqueEmail } from "./helpers";

// ---------------------------------------------------------------------------
// Step 17: the structured log line of every tool call, and the span helper.
// The log line is what OBSERVABILITY.md tells you to search for, so these
// tests pin its shape: company first, the fields a dashboard counts, and
// nothing private (no arguments, emails, names or tokens).
// ---------------------------------------------------------------------------

let a: Connection & { email: string };

beforeAll(async () => {
  const email = uniqueEmail("obs-a");
  a = { ...(await connect({ email, name: "Observability A" })), email };
  expect(await seedCompany(a.orgId)).toBe(12);
});

/** Runs `work` while capturing console.log, and returns the JSON log lines it wrote. */
async function captureLogs(work: () => Promise<unknown>): Promise<Array<Record<string, unknown>>> {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
  return lines.flatMap((line) => {
    try {
      const parsed = JSON.parse(line) as unknown;
      return parsed && typeof parsed === "object" ? [parsed as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });
}

const toolCalls = (logs: Array<Record<string, unknown>>) => logs.filter((l) => l.event === "tool_call");

describe("one structured log line per tool call", () => {
  afterEach(() => vi.restoreAllMocks());

  it("a successful call logs company, user, request, tier, tool, outcome and duration, and nothing private", async () => {
    const logs = await captureLogs(() => callTool(a.token, "list_stock", { supplier: "Sialkot", page_size: 5 }));
    const calls = toolCalls(logs);
    expect(calls).toHaveLength(1);
    const line = calls[0];
    expect(Object.keys(line).slice(0, 4)).toEqual(["org_id", "user_id", "request_id", "tier"]);
    expect(line).toMatchObject({ org_id: a.orgId, user_id: a.userId, tier: "shared", tool: "list_stock", outcome: "ok" });
    expect(typeof line.duration_ms).toBe("number");
    expect(line.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(line).not.toHaveProperty("error_type");
    expect(typeof line.trace_id).toBe("string");
    // The arguments (a supplier name filter), the email and the token are not logged.
    const text = JSON.stringify(logs);
    expect(text).not.toContain("Sialkot");
    expect(text).not.toContain(a.email);
    expect(text).not.toContain(a.token);
  });

  it("a call the tool refuses logs outcome error with the fixed error type tool_error", async () => {
    const logs = await captureLogs(() => callTool(a.token, "get_purchase_order", { po_no: "PO-999999" }));
    const [line] = toolCalls(logs);
    expect(line).toMatchObject({ tool: "get_purchase_order", outcome: "error", error_type: "tool_error" });
    expect(JSON.stringify(logs)).not.toContain("PO-999999");
  });

  it("a call that needs confirmation logs confirmation_requested, not an error", async () => {
    const logs = await captureLogs(() => callTool(a.token, "clear_po_draft"));
    const [line] = toolCalls(logs);
    expect(line).toMatchObject({ tool: "clear_po_draft", outcome: "confirmation_requested" });
    expect(line).not.toHaveProperty("error_type");
  });

  it("every /mcp request also logs mcp_request with its method, company first", async () => {
    const logs = await captureLogs(() => callTool(a.token, "view_po_draft"));
    const request = logs.find((l) => l.event === "mcp_request");
    expect(request).toMatchObject({ org_id: a.orgId, user_id: a.userId, method: "tools/call" });
  });

  it("a tool call is still written to the audit log (step 16), with the same tool and outcome", async () => {
    await callTool(a.token, "get_company_settings");
    const audit = await callTool(a.token, "list_audit_log", { tool: "get_company_settings", limit: 1 });
    expect(audit.result.structuredContent.entries[0]).toMatchObject({ tool: "get_company_settings", outcome: "ok", by_you: true });
  });
});

describe("error types are fixed words, never messages", () => {
  it("names the errors the server knows", () => {
    expect(errorType(new DatabaseUnavailableError("x"))).toBe("database_unavailable");
    expect(errorType(new TenantPlacementError("x"))).toBe("tenant_placement");
    const zod = new Error("bad input");
    zod.name = "ZodError";
    expect(errorType(zod)).toBe("validation");
    const timeout = new Error("slow");
    timeout.name = "TimeoutError";
    expect(errorType(timeout)).toBe("timeout");
    expect(errorType(new Error("Rate limit reached"))).toBe("rate_limited");
  });

  it("anything else is internal, and the message (which may hold data) is never the type", () => {
    expect(errorType(new Error("customer ali@example.com not found"))).toBe("internal");
    expect(errorType("a thrown string")).toBe("internal");
  });
});

describe("withSpan", () => {
  it("returns the work's result", async () => {
    await expect(withSpan("test.ok", { "test.attr": 1, "test.skip": undefined }, async () => 42)).resolves.toBe(42);
  });

  it("passes the work's error through unchanged", async () => {
    const error = new DatabaseUnavailableError("down");
    await expect(withSpan("test.fail", {}, async () => Promise.reject(error))).rejects.toBe(error);
  });

  it("nests and never throws from the helpers, traced or not", async () => {
    const result = await withSpan("test.outer", {}, () =>
      withSpan("test.inner", {}, async () => {
        annotateSpan({ "test.inner": true });
        return currentTraceId();
      }),
    );
    expect(typeof result).toBe("string");
  });
});
