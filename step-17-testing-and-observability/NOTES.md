# Step 17 notes: Testing and observability

**Live MCP URL:** https://learn-mcp-step-17.naveed-tech-lab-1.workers.dev/mcp

> Step 17 runs on the **third Cloudflare account** (subdomain `naveed-tech-lab-1.workers.dev`),
> like step 16, because the second account (steps 11 to 15) is at the Free plan's limit of 10
> Hyperdrive configs. Its business data is still in the second Neon project (`learn-mcp-2`).

## What I built

Stockroom wanted to know, before more companies join, that a change can't quietly break the
server and that a failure can be found fast. So the server now has a test plan, an eval set,
structured logs, traces and an architecture check.

- **Test plan.**
  - **Unit tests** catch wrong logic in one function, for example the error types, the span
    helper and the eval scoring.
  - **Integration tests over MCP**, in the Workers runtime against a real Postgres, catch
    what only shows up when everything runs together: sign-in, scopes, row-level security,
    tenant routing, Durable Objects, queues, the Workflow, Tasks, events and widgets. The
    cross-tenant suite (`test/tenancy/`) is part of this.
  - **Evals** catch what no test can: whether a model picks the right tool for a real request.
  - **Traces and logs** catch what happens in production, after the tests pass.
- **Architecture as the control** (`ARCHITECTURE.md`, `scripts/check-architecture.sh`). The
  server's boundaries are 8 rules, A1 to A8:
  - only `src/db.ts` imports the driver, opens a transaction and sets the tenant (A1, A2);
  - widgets never import server code or the driver (A3);
  - Durable Object names come only from `tenantObjectName()` (A4);
  - KV keys come only from `tenantKey()` (A5);
  - `env` is read only in the entry files (A6);
  - test code never goes into the Worker (A7);
  - no tool input has an `orgId`, `userId` or `company_id` field (A8).

  The check runs first in CI. It names the rule, the file and the line, and exits 1 on a
  crossing (2 if it can't search). A rule and the code it governs never change in the same
  commit.
- **Structured logs** (Workers Logs).
  - Every tool call writes one `tool_call` line, company first: `org_id`, `user_id`,
    `request_id`, `tier`, then `tool`, `outcome`, `duration_ms`, `error_type` (a fixed word
    such as `tool_error`, `validation` or `database_unavailable`) and `trace_id`.
  - It never logs arguments, results, emails, tokens or secrets.
  - `mcp_request` also carries the `trace_id`.
  - Logs are not sent to the client: the MCP Logging feature is deprecated in the 2026-07-28 spec.
- **Traces** (`src/telemetry.ts`, `withSpan`). Cloudflare traces fetch, KV, D1, Durable
  Objects and queue sends by itself, but not Postgres through Hyperdrive or Workflows. So the
  server adds these spans:
  - `tools/call <tool>`, with `gen_ai.tool.name`, `tenant.org_id`, `tenant.tier`,
    `enduser.role`, the outcome and the `error.type`;
  - `db.transaction` and `db.connect`;
  - `queue.send` and `queue.process`;
  - `workflow.create`, `workflow.status`, `workflow.send_event` and `workflow.terminate`.

  Logs and traces are both on in `wrangler.jsonc`. `OBSERVABILITY.md` says where to look for
  each kind of problem.
- **Eval set** (`evals/tool-choice.json`): 30 realistic prompts from a manager and a staff
  member. Each prompt gives the expected tool, the arguments that matter, any tool that is
  also acceptable (a declared overlap) and the widget it should show. 10 of them are
  read-only prompts for the MCP connector run.
- **Automated eval script** (`npm run evals`, `scripts/evals.ts`), through the Claude API.
  - It signs in to the server as the eval user (OAuth with PKCE, `scripts/eval-auth.ts`) and
    reads `tools/list`.
  - Part 1 (choice only) checks which tool Claude picks without running it.
  - Part 2 runs the read-only prompts through the **MCP connector**
    (`mcp-client-2025-11-20`, read-only tools allowlisted), so nothing is written.
  - It writes a results table to `evals/results/`.
  - The API key stays in `.env` and is sent only to `api.anthropic.com`.
- **`test/evals-set.test.ts`** keeps the eval set honest in CI:
  - every expected tool exists;
  - every expected argument is in that tool's input schema;
  - every widget matches the tool's `ui://` resource;
  - connector prompts name only read-only tools.
- **Tenant rules kept.** The company still comes only from the verified token. Step 16's
  confirmations, scopes and audit log are unchanged. `TENANCY.md` and `SECURITY.md` have
  step 17 sections.

## Resources (step 17 only, third Cloudflare account)

- Worker `learn-mcp-step-17`, with new secrets `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY`,
  and observability logs and traces on.
- D1 `learn-mcp-step-17-auth` (auth migrations applied), and a new KV namespace.
- Two new Hyperdrive configs (shared and enterprise), query caching off on both.
- Queues `learn-mcp-step-17-order-imports`, `learn-mcp-step-17-events` and their `-dlq`
  queues, the Workflow `learn-mcp-step-17-sales-report`, Durable Objects `UserState` and
  `EventHub`, and two rate limiting bindings.
- Neon project `learn-mcp-2`, with branches `step-17` (deployed) and `step-17-dev` (local), made
  from `step-16`. There was no new migration, so migrations 001 to 017 are byte for byte the
  same as step 16.

## Test results

- `npm test`: **25 files, 300 tests passed**, run with `--no-file-parallelism --maxWorkers=1`
  because of RAM. That is 22 more than step 16:
  - `test/observability.test.ts`: the `tool_call` log shape, the error types and the spans;
  - `test/evals-set.test.ts`: the eval set checked against `tools/list`.
- `npm run typecheck`: clean. `npm run check:architecture`: OK.
- `npm run eval:retrieval:ci`: PASS (found 6, abstained 2).
- **Flaky test fixed.** The first full run had 277 of 278 passing. Step 16's "slows down
  password guessing per IP" sent 25 sign-ins but got no `429`. The rate limit counts in fixed
  one-minute windows, so 25 tries that cross a minute boundary split into two windows and each
  stays under 20. The test now sends 45 tries, which reaches 20 in one window wherever the
  boundary falls.
- **CI:** `.github/workflows/step-17-testing-and-observability.yml` runs these in order: the
  architecture check, the typecheck, the retrieval eval, then every test, including the
  cross-tenant suite, against Postgres with pgvector on every push.

### The deliberate driver import

I added `import pg from "pg";` to `src/tools.ts`, which crosses rule A1, and ran
`npm run check:architecture`:

```
RULE A1: src/tools.ts:1: the database driver is imported outside src/db.ts: import pg from "pg"; // DELIBERATE crossing for step 17: never commit
check-architecture: 1 crossing(s) of ARCHITECTURE.md. Fix the code, or change the rule in its OWN commit.
exit=1
```

Then I removed the line, and the check passed again (exit 0).

## Evals

**The automated run could not be done: the Claude API account has no credits.**
`npm run evals` signed in to the server and read `tools/list` (32 tools, 18 read-only). Then the
API answered *"Your credit balance is too low to access the Anthropic API"*, so no prompt was
scored and nothing was charged. The script is written, typechecked and tested, and will run as
soon as the account has credits.

So I did the complete manual pass instead, as in
[The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md). I ran all 30
prompts in claude.ai (company A) and in ChatGPT (company B), each in a new chat. The results are
in [`evals/manual-pass.md`](evals/manual-pass.md). Each call was checked in the audit log, not
taken from what the model said.

| Client | First pass | Final |
| --- | --- | --- |
| claude.ai | 26 pass, 3 overlap, 1 fail | 28 pass, 1 overlap, 1 fail |
| ChatGPT | 16 pass and 1 overlap for certain; the other 13 had no call that could be tied to them, so they were run again | 21 pass and 1 overlap; 3 denied in ChatGPT's own permission prompt; 4 answered with no call to the server; 1 call that can't be tied to one prompt |

The widgets showed in both clients: the sales chart, the orders table, the order form and the
report's progress.

**Tool-set review** (my decisions):

1. `list_recent_events`: "What's new?" got no tool call in Claude. I changed the description
   and redeployed (version `712c6174`). ChatGPT called the tool again, but Claude still
   didn't. This stays an open finding.
2. `get_sales_summary` and `answer_business_question` overlap on "top customers". **Note
   only**: both are allowed for that prompt, and both read the same rows.
3. `generate_sales_report` and `start_sales_report`. **Note only**: both stay. The retry
   picked the one with the progress widget.

## Deployed tests (2026-12-09)

- **Claude** ("Naveed Qureshi's company", shared tier, standard policies, admin): 30 eval
  prompts. All three confirmations (`clear_draft`, `update_company_settings`,
  `bulk_import_orders`) stopped at the confirmation and were declined, so nothing changed.
- **ChatGPT** ("Muhammed Naveed's company", dedicated tier, strict policies, admin): 30 eval
  prompts. Its rows are only in `stockroom_enterprise`.
- **Setup:** company B was set to the dedicated tier **before** seeding. Then each company got
  125 demo orders, and company A got the standard policies and company B the strict ones.
- **Logs checked live** (`wrangler tail`, version `712c6174`): one `get_company_settings` call
  wrote, with the company first and the ids elided here:

  ```
  "event":"mcp_request","method":"tools/call","trace_id":"b3baf8c95222c2ba1f1022329dfda057"
  "event":"tool_call","tool":"get_company_settings","outcome":"ok","duration_ms":11,"trace_id":"b3baf8c95222c2ba1f1022329dfda057"
  ```

  Both lines have the same `trace_id`, so the log line leads to its trace. The tail had no
  email, token, password or key in it.

## Screenshots

`claude.png` and `chatgpt.png` show the passing CI run, the eval totals, and a real
Cloudflare trace of a tool call from each client: `tools/call list_orders` from Claude and
`tools/call list_recent_events` from ChatGPT. Claude Code put them together from
screenshots of my GitHub Actions run and my Cloudflare dashboard.

## Findings

- **A client's words are not proof that a tool ran.** For prompts like "average order value"
  and "products never sold", ChatGPT showed steps such as "Calculated Average Order Value for
  2026", but the audit log of company B had no call for them. Those answers did not come from
  this server. The audit log and the `tool_call` line are the only proof.
- **Two layers of confirmation in ChatGPT.** For write tools (create an order, change the
  currency, invite a member), ChatGPT asked its own "allow?" first. When I denied it, nothing
  reached the server. Claude went straight to the server's confirmation.
- **A better description is not always enough.** Claude still answered "What's new?" without a
  tool after the description fix, while ChatGPT used the tool both times. The eval caught a gap
  that no unit test could.
- **Overlaps are a design choice, and the eval set declares them** (`also_ok`), so an
  acceptable second tool is scored as overlap, not as a failure.
- **A test that passed was still flaky.** Fixed rate-limit windows made the step 16 test depend
  on the clock. A full run showed it, and a bigger count fixed it.
- **Postgres and Workflows are invisible to automatic tracing.** Without the custom
  `db.connect` and `db.transaction` spans, a slow Neon wake-up would look like a slow tool.

## Practice

Practice: 1 B, 2 C, 3 B, 4 D, 5 A, 6 D, 7 C, 8 A, 9 B, 10 D

## Reflection

- **What I learned:** Building a working AI tool integration is not just writing code. I learned that ChatGPT can look successful without calling the server, so audit logs confirm what really ran; that Claude may not pick the expected tool even with a good description, so realistic evals are needed; that some services are not traced automatically, so custom spans are needed for database and workflow operations; that fixed-window rate limits can make tests flaky; and that evidence must be documented honestly.
- **What was hard and how I got past it:** Date mismatches and architecture-check false positives, which I fixed by setting the compatibility date in UTC and excluding build folders; flaky rate-limit tests and API key problems, which I fixed by making the test reliable and doing a manual verification pass when API credits were unavailable; and tool execution and observability, where I checked audit logs, restarted Docker and added custom tracing spans.
- **What I will learn next on my own:** I will learn to design more reliable automated evaluations for AI agents and tool usage, explore advanced observability, distributed tracing and performance monitoring, and learn how to improve LLM judge accuracy and make AI tool-calling behaviour more consistent.
