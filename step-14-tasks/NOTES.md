# Step 14 notes: Long-running work with Tasks

**Live MCP URL:** https://learn-mcp-step-14.naveed-tech-lab.workers.dev/mcp

> Like steps 11 to 13, step 14 runs on the **second Cloudflare account** (subdomain
> `naveed-tech-lab.workers.dev`). Steps 01 to 10 stay live on the first account. From this step
> the business data is in a **second Neon project** (`learn-mcp-2`), because the first one was at
> the Free plan's branch limit.

## What I built

Stockroom's sales report can now cover any run of months (up to 36), and it runs as an
**MCP task** on top of the step 13 Workflow. A client that supports the Tasks extension gets a task
handle at once and follows it; a client that doesn't gets the step 13 behaviour (a `run_id` and the
status tool).

- **The Tasks extension** (`src/tasks.ts`, 2026-07-28 spec, `io.modelcontextprotocol/tasks`):
  - The server declares it in `server/discover`.
  - When the client declares it on the request, `generate_sales_report` answers with a
    `CreateTaskResult` (`resultType: "task"`, `taskId` = the run id, `status: working`,
    `pollIntervalMs: 3000`).
  - `tasks/get` maps the run's row and the Workflow engine's status to a task status:
    `working` (with progress such as "Reading orders: page 1 of 2"), `input_required`, `completed`
    (with the report as the result), `failed` or `cancelled`.
  - `tasks/update` answers `input_required` and `tasks/cancel` stops the run. There is no
    `tasks/result` or `tasks/list` in this version.
- **A confirmation inside the task.** A report of more than 12 months pauses in `input_required`.
  The Workflow waits with `step.waitForEvent` (1 day). `tasks/get` returns a form elicitation
  ("Build this report"), and `tasks/update` sends the answer to the Workflow as an event:
  - yes: the report is built;
  - no, or no answer within a day: it is cancelled.
- **Authority at run time.** The answer is accepted only from the person who started the run, in
  the same company, and that person is re-checked as a member in D1 when it arrives. A starter
  removed while the task waits gets the task cancelled ("no longer a member").
- **Tenant isolation.** Every task is looked up by `org_id` AND `created_by` under row-level
  security before anything else, and every miss is the same "Task not found" (-32602). So another
  company, or a colleague in the same company, can't read, answer or cancel my task.
- **Fallback for clients without tasks:**
  - `generate_sales_report` returns a `run_id` to follow with `get_report_status`.
  - A report of more than 12 months uses the two-call confirmation (`confirm_large_report: true`).
  - New `cancel_sales_report` tool.
- **Widget** `ui://stockroom/task-status.html` (React): a progress bar from pages read, a Cancel
  button, and the summary (stats, top products and customers). It polls `get_report_status`.
- **Migration 015** `report_tasks`: adds the period (`period_start`, `months`), `orders_in_period`,
  `confirmed_by`, `cancelled_reason` and `updated_at`, and the new statuses `awaiting_confirmation`
  and `cancelled`. No new grants. Migrations 001 to 014 are copied byte for byte.

## Resources (step 14 only, second Cloudflare account)

- Worker `learn-mcp-step-14` (secret `BETTER_AUTH_SECRET` only).
- Workflow `learn-mcp-step-14-sales-report`.
- D1 `learn-mcp-step-14-auth`, KV namespace for step 14.
- Queues `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq`.
- Hyperdrive configs for the shared and enterprise databases, query caching off on both.
- Neon project `learn-mcp-2` (new), branches `step-14` (deployed) and `step-14-dev` (local), each
  with `neondb` (shared tier) and `stockroom_enterprise` (dedicated tier). Migrations 001 to 015
  applied on both branches.

## Test results

- `npm test`: **20 files, 214 tests passed** (run with `--no-file-parallelism --maxWorkers=1` on
  this PC because of RAM).
- New `test/tasks.test.ts`:
  - the period arithmetic;
  - discover declares the extension;
  - task handle → completed with the report;
  - 18 months → `input_required` → yes → completed;
  - no → cancelled;
  - `tasks/cancel` terminates the Workflow;
  - `tasks/result` is -32601 and an unknown task is -32602;
  - the fallback `run_id` and two-call confirmation;
  - `cancel_sales_report`, and a cancel that arrives after the run finished (see Findings);
  - bad ranges refused.
- New `test/tenancy/tasks.test.ts`:
  - company B and a same-company colleague get "Task not found" for get, update and cancel;
  - a dedicated company's task is only in its own database;
  - the starter is removed while the task waits in `input_required` → cancelled, and their token
    gets 403;
  - the starter is demoted → the run continues (a member is enough to build it);
  - an answer from another user → cancelled;
  - no answer → cancelled.
- `npm run typecheck`: clean. `npm run eval:retrieval:ci`: PASS (found 6, abstained 2).

## Deployed tests (2026-12-09)

- **Claude** ("Naveed Qureshi's company", shared tier, standard policies), screenshot `claude.png`:
  - the 2026 report: 114 orders, revenue 3,599,650, best month 2026-04;
  - the 18-month report (2025-07 to 2026-12): Claude asked me in chat, I confirmed, and it was
    built with 125 orders;
  - a third 18-month run was cancelled before it read any orders.
- **ChatGPT** ("Muhammed Naveed's company", dedicated tier, strict policies), screenshot
  `chatgpt.png`: the same three tests. The 2026 report and the confirmed 18-month report worked.
  The cancel test found a bug (see Findings), fixed and redeployed the same day.

### Client support for the Tasks extension

The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) has no Tasks
entry for Claude or ChatGPT yet. In my tests **neither client declared the Tasks extension** on its
requests. I could tell because the 18-month report got the plain fallback answer ("Confirm in the
chat") instead of an `input_required` form. So both used the fallback (`run_id`, the status tool,
the two-call confirmation and `cancel_sales_report`), and the widget showed progress by polling.
The task path is covered by the automated tests above.

## Findings

- **A cancel race, found in ChatGPT.**
  - What happened: the 2026 report is quick, so it was already saved and waiting for approval when
    `cancel_sales_report` arrived. The old cancel stopped the Workflow anyway and said
    `cancelled: true`. The row stayed `awaiting_approval`, so `get_report_status` then showed the
    run as **failed**.
  - The fix: the row is now marked cancelled first, in one UPDATE that only matches a run that is
    still running or waiting for its size confirmation. The Workflow is stopped only if that
    matched. Otherwise the tool says the run had already finished and changes nothing.
  - A stopped engine now reads as `cancelled`, never `failed`.
  - A test covers it.
- **The SDK (`@modelcontextprotocol/server` 2.4.0) only knows the older task types.** I added
  `tasks/get`, `tasks/update` and `tasks/cancel` as custom request handlers and declared the
  extension myself. The SDK moves `inputResponses` out of the request params into the request
  context, so `tasks/update` reads it from there. A small probe test proved this before I built on
  it.

## Practice

Practice: 1 B, 2 D, 3 A, 4 B, 5 C, 6 A, 7 D, 8 C, 9 D, 10 A

## Reflection

- **What I learned:** I learned how the MCP Tasks extension works and how clients track long-running work through task IDs and status updates. I learned how to put MCP Tasks on top of a Cloudflare Workflow, with task creation, progress, cancellation and error handling. I also learned how to write custom task handlers, keep tasks secure per company, handle a cancellation race, and build fallback tools for clients that don't support Tasks.
- **What was hard and how I got past it:** I hit the Neon branch limit on the free plan, because the previous project already had 10 branches, so I created a new Neon project called `learn-mcp-2` and moved step 14 there. Neither Claude nor ChatGPT supported the Tasks extension directly, so I built a fallback with `run_id`, `get_report_status` and `cancel_sales_report`, and wrote custom handlers for `tasks/get`, `tasks/update` and `tasks/cancel` because the SDK only supported the older Tasks version. I also found a cancellation race, where the report finished before the cancel request arrived; I fixed it by cancelling only unfinished Workflow runs and making stopped runs show as `cancelled`. Because my PC has limited RAM, I ran the 214 tests one file at a time.
- **What I will learn next on my own:** I will explore more advanced MCP features, such as notifications, resources, prompts and the protocol's other capabilities. I will learn more about production deployment, monitoring, logging and debugging, so I can build reliable applications. And I will keep improving at automated testing, security and performance for multi-tenant applications.
