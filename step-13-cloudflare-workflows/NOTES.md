# Step 13 notes: Durable jobs with Cloudflare Workflows

**Live MCP URL:** https://learn-mcp-step-13.naveed-tech-lab.workers.dev/mcp

> Like steps 11 and 12, step 13 runs on the **second Cloudflare account** (subdomain
> `naveed-tech-lab.workers.dev`). Steps 01 to 10 stay live on the first account.

## What I built

Stockroom's year-end sales report takes several stages and has to wait for a manager's approval
before it is published. It now runs as a durable Cloudflare Workflow inside the same Worker that
serves `/mcp`, so it survives crashes and redeploys, and the model can check on it.

- **`SalesReportWorkflow`** (`src/report-workflow.ts`), bound as `REPORT_WORKFLOW`
  (`learn-mcp-step-13-sales-report`). Its named steps, each saved when it finishes:
  1. `check starter`: the envelope's user is still a member, and the run's row exists in THIS
     company, started by them. A run whose params name another company finds no row and writes
     nothing.
  2. `read orders page N`: 100 orders at a time by keyset paging on `order_id`, returning only
     the page's sums in cents (never raw rows), so the saved state stays small.
     `pause after page N` (`step.sleep`, 1 second) spreads the reads out.
  3. `compute totals`: adds the pages into one report (totals, all 12 months, best month,
     top 10 products and customers). Pure and deterministic.
  4. `save report`: re-checks the starter in D1, then saves the report to `sales_reports`.
  5. `wait for approval`: `step.waitForEvent` (type `report-approval`, timeout 7 days). The
     instance sleeps with no CPU until the event comes or the timeout ends the run as `expired`.
  6. `publish report`: re-checks BOTH people in D1 right before publishing (the approver is
     still an admin of the same company, the starter still a member). If either lost the right,
     the run ends `refused` with a clear reason.
- **Why each step is safe to retry (idempotent).** Reads are the same on every try (keyset
  paging). Progress only goes up (`GREATEST(pages_read, n)`). The report is overwritten by
  `run_id` with the same JSON. The final status moves out of `awaiting_approval` only once
  (`UPDATE … WHERE status IN ('running','awaiting_approval')`), so a retry after publishing never
  flips it, and approving twice changes nothing.
- **Three tools** (`src/tools.ts`):
  - `start_sales_report` (any member, `ADDS_DATA`): records the run in Neon first, then creates
    the Workflow instance with `id = run_id` and the tenant envelope as params, and answers at
    once with the `run_id`.
  - `get_report_status` (`READ_ONLY`): looks the run up in Neon under row-level security FIRST,
    so another company's run id is simply not found, then asks the engine for its status. Returns
    status, stage, pages read, a short summary (not the raw data), the next step, and for a failed
    run the stage and "start a new report" (never a stack trace).
  - `approve_report` (admins only, idempotent, not destructive): only for a run of this company
    in `awaiting_approval`; sends the event with the approver's envelope from the verified token.
- **Migration 014** `sales_reports`: primary key `(org_id, run_id)`, statuses `running`,
  `awaiting_approval`, `published`, `refused`, `expired`, `failed`; forced RLS; the connector
  gets SELECT, INSERT and UPDATE only.

## Resources (step 13 only, second account)

- Worker `learn-mcp-step-13` (secret `BETTER_AUTH_SECRET` only).
- Workflow `learn-mcp-step-13-sales-report` (class `SalesReportWorkflow`, created by deploy).
- D1 `learn-mcp-step-13-auth`, KV `learn-mcp-step-13-kv`.
- Queues `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq` (step 12's
  imports still work here, on their own queues).
- Hyperdrive `learn-mcp-step-13` (shared) and `learn-mcp-step-13-enterprise` (dedicated), query
  caching off on both.
- Neon branch `step-13` from `step-12`. **No `step-13-dev`:** the project was at the Free plan's
  10 branches, so local dev uses `step-13` too (`scripts/owner-db.ts`). I deleted `step-12-dev`
  in the console to make room. From step 14 I plan to start a second Neon project.

## Test results

- `npm test`: **18 files, 196 tests passed** (179 from step 12 plus 17 new). On this PC they need
  `--no-file-parallelism --maxWorkers=1` because RAM is short.
- New `test/reports.test.ts`: the arithmetic; start → awaiting_approval → approve → published
  through the tools (totals match `answer_business_question`); a member can't approve; a page step
  that fails twice ("Neon timeout") is retried and still publishes; a step that keeps failing shows
  as `failed` with what to do next; no approval in time → `expired`; **the approver demoted between
  approval and publish → refused, not published**; the starter removed before publish → refused;
  the starter removed before the run → nothing saved.
- New `test/tenancy/reports.test.ts`: params with company B's envelope can't read or write A's
  run; A's company with B's user is refused; an approval from B's admin, or naming A with B's user,
  does not publish; `get_report_status` and `approve_report` never show or approve another
  company's run; the dedicated company's report is only in its own database.
- `npm run typecheck`: clean. `npm run eval:retrieval:ci`: PASS (found 6, abstained 2).

## Local test (`wrangler dev` on 8788, 2026-12-09)

A throwaway local company seeded on `step-13`, driven by a script over OAuth: start (2026) →
`awaiting_approval` after ~6 s (2 pages, 114 orders, best month 2026-04) → `approve_report` →
`published` after ~4 s. Not the MCP Inspector.

## Deployed tests (2026-12-09)

- Claude: "Naveed Qureshi's company" (shared, standard policies), screenshot `claude.png`.
- ChatGPT: "Muhammed Naveed's company" (dedicated, set before seeding; strict policies),
  screenshot `chatgpt.png`.
- Each company has 125 demo orders. In both I started the 2026 report, checked it until it was
  saved, approved it and saw it published.
- Runs can be watched in the Cloudflare dashboard: Workers & Pages → Workflows →
  `learn-mcp-step-13-sales-report`.

## Findings

- **RAM was the real blocker.** WSL (Docker + Ubuntu) had taken about 5.5 GB of this PC's
  5.8 GB, so Docker and the tests hung. I capped WSL in `%UserProfile%\.wslconfig`
  (`memory=2GB`, `swap=2GB`), restarted WSL and Docker as admin, and the tests ran.
- A rename of `step-12` to `step-13` also changed a comment in the already-applied migration 013,
  and the migration runner refused it. I restored the file exactly: applied migrations never change.

## Practice

Practice: 1 C, 2 B, 3 A, 4 D, 5 B, 6 B, 7 A, 8 C, 9 D, 10 C

## Reflection

- **What I learned:** I learned how Cloudflare Workflows handle long-running jobs, retries and approvals. Because a workflow step can run again, I made the database writes idempotent, used `step.waitForEvent` to wait for the manager's approval, and added fresh role checks right before publishing, so a user whose permissions were revoked can't approve or publish a report. I also learned that a migration that has already been applied must never be changed, because editing it makes the migration check fail.
- **What was hard and how I got past it:** I hit Neon's branch limit on the free plan, so I had to delete the old step 12 development branch before I could continue. Docker and memory were harder: WSL was using almost all of my RAM, so the tests kept hanging. I limited WSL to 2 GB, restarted WSL, and ran the tests one file at a time. I also had to stop an old development server that was still holding port 8788.
- **What I will learn next on my own:** I want to go deeper into Cloudflare Workflows, especially long-running tasks, retries, events and recovering on their own after a failure. I also want to get better at managing Neon: branches, safe migrations, transactions and database performance. And I want to keep improving at security and testing, including tenant isolation, role-based access control, automated tests and reliable production deployments.
