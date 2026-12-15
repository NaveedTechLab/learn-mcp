# Step 19 notes: Generative UI, an intent-driven sales dashboard

**Live MCP URL (production):** https://learn-mcp-step-19.naveed-tech-lab-1.workers.dev/mcp

> Step 19 runs on the **third Cloudflare account** (subdomain `naveed-tech-lab-1.workers.dev`),
> like steps 16 to 18. Its business data is in the second Neon project (`learn-mcp-2`).
> Step 19 is **production only**: the account had 8 of 10 Hyperdrive configs and the Neon
> project 8 of 10 branches, which left room for production (2 configs) and the dev branch,
> but not for a staging copy. Both limits are now full (10 of 10); step 20 needs a cleanup
> first (`docs/costs-and-cleanup.md`).

## What I built

- **`show_sales_dashboard`** (`src/dashboard.ts`, `src/tools.ts`): the model turns a request
  into a period (`last_quarter`, `year_to_date`, `last_12_months`, ...) and 1 to 4 approved
  panels. The server fills each panel with live data for the caller's company only.
  - Neon (one read-only tenant transaction, RLS): `kpis` (vs the previous period and the
    monthly target), `trend`, `top_products`, `top_customers`, `orders`, `lapsed_customers`.
  - The user's own Durable Object: `draft`.
  - Neon tables written by the queue and the Workflow: `imports` and `reports`.
  - At most 10 rows a panel; the text answer quotes names as data and ends with the data note.
- **Widget library** (`widgets/shared/components.tsx` + `components.css`): `Panel`,
  `KpiCard`/`KpiRow`, `BarChart`, `DataTable`, `StatusList`, one set of props and the host's
  theme. The new `ui://stockroom/sales-dashboard.html` screen composes them; the sales chart
  now uses `BarChart` and `DataTable` too. All values are React text, never HTML.
- **Period buttons** in the dashboard call the tool again through the host, as the same user.
- **Skill:** `monthly-sales-review` 1.1.0 sends overview questions to the dashboard, and
  `references/widgets.md` maps questions to screens.
- **Design:** `DASHBOARD.md` (architecture and ten example intents).
- **Eval set:** `evals/dashboard-intents.json` (20 prompts with expected tool, panels and
  widget); `npm run evals -- --set=dashboard` runs it through the Claude API, and the scorer
  marks a missing panel as `wrong_args`. Results by hand: `evals/dashboard-manual-pass.md`: all 20 prompts in both clients
  (second session 2026-12-16), Claude 19 of 20 and ChatGPT 19 of 20 pass or overlap (95%).
- **Server instructions:** one line added after the first Claude pass (see Findings).
- **`check:environments`** now checks that step 19 shares no resource with step 18 (and
  still compares staging with production if `env.staging` is added back).
- Kept: tenant rules, step 16 confirmations, scopes and audit log, step 17 architecture
  check, logs, spans and evals, step 18 release docs and smoke script.

## Resources (step 19 only, third Cloudflare account)

- Worker `learn-mcp-step-19`, secrets `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` (new values).
- D1 `learn-mcp-step-19-auth` (4060a220…), auth migration applied.
- KV `learn-mcp-step-19-kv` (4543b9c8…).
- Queues `learn-mcp-step-19-order-imports`, `-events`, and their `-dlq` queues.
- Workflow `learn-mcp-step-19-sales-report`; rate-limit namespaces 1901 and 1902.
- Hyperdrive `learn-mcp-step-19` (55fbe45a…) and `learn-mcp-step-19-enterprise` (da2522db…),
  caching off.
- Neon `learn-mcp-2`: branches `step-19` (from `step-18`) and `step-19-dev` (from `step-19`).
  No new migrations: 001 to 017 are unchanged.
- Companies (ids from the remote D1, by name):
  - A "Naveed Qureshi's company": shared tier, standard policies (Claude).
  - B "Muhammed Naveed's company": dedicated tier (`stockroom_enterprise`), strict policies
    (ChatGPT), set dedicated before seeding. Both have 125 orders and are embedded.

## Test results

- Tests: 26 files, 311 tests passed. The first run failed 3 tests, which were fixed. Only
  `dashboard.test.ts` and `sales.test.ts` were run again (26 passed); the full suite was not
  run again. After the server-instructions change, 3 files ran again (56 passed).
  - New `test/dashboard.test.ts`: periods, panel order and size limits, draft from the
    Durable Object, the 4-panel limit, **company B sees none of A's numbers, customers,
    orders or draft**, and the eval set's validity.
  - The test database is Docker `learn-mcp-step-19-pg` on port 55437.
- Typecheck green. Architecture check: no crossings of the 8 rules.
- Retrieval eval (CI): at or above the baseline (found 6, abstained 2).
- `check:environments`: production shares none of its 17 resources with step 18.

## CI/CD

`.github/workflows/step-19-generative-ui-dashboard.yml`:
- `test` runs the same checks as above.
- `production` deploys after a manual approval.
- `eval-gate` runs after production. Without `ANTHROPIC_API_KEY` (no credit) it fails by
  design, as in step 18.

## Deployed tests (2026-12-10, production)

Every call was checked in Neon's `audit_log` on branch `step-19`.

- **Claude, company A (shared, `neondb`):**
  - Run 1: no screen. "How did we do last quarter?" called `get_company_settings`,
    `get_company_playbook`, `get_sales_summary` and `answer_business_question`; "best
    customers ... stopped ordering" called `answer_business_question` twice.
  - Run 2, after the fix (version `4ccb292d`): "last quarter" showed two sales charts
    (`get_sales_summary` x2, Q3 vs Q2). "Best customers ... stopped ordering" showed the
    dashboard (`show_sales_dashboard` ok) with top customers and lapsed customers.
  - Q3 revenue 1,004,750.00 from 32 orders.
- **ChatGPT, company B (dedicated, `stockroom_enterprise`):**
  - "Sales overview for the last 12 months": `show_sales_dashboard` ok, with KPIs, revenue
    by month and top products.
  - "What needs my attention today?": `show_sales_dashboard` ok, with lapsed customers,
    latest orders, draft and imports.
  - Both rows are only in the dedicated database.

## Screenshots

- `claude.png`: two intents, two screens (sales chart, then the dashboard), company A.
- `chatgpt.png`: two intents, two different dashboards, company B.

## Findings

- **Claude did not use the dashboard at first.** It answered with text tools. One line in
  the server instructions fixed it for the customer question. For "last quarter", Claude
  still prefers the chart (an acceptable overlap). The fix came from evidence, and the tool
  description stayed the same.
- **Generative UI worked well** for broad questions ("overview", "what needs attention"):
  one call, the right panels, live data, and period buttons to explore.
- **A fixed UI is better** for focused jobs: paging through orders (`list_orders`),
  entering an order (form), and following a report (task status). These screens were kept.
- **Comparison periods** for `last_12_months` start before the demo data (Dec 2025), so
  the "vs previous" change looks huge (+899.9%). The numbers are right, but the comparison
  can mislead on short histories.
- **ChatGPT** picked sensible panels on its own and drew its own charts as well, beside
  the widget.
- Docker restarted during the work, so the step 17 and 18 test DB containers (run with
  `--rm`) are gone. Start them again with `npm run test:db:start` in those folders.

## Practice

Practice: 1 C, 2 D, 3 A, 4 D, 5 C, 6 B, 7 A, 8 B, 9 D, 10 A, 11 C, 12 A, 13 D, 14 B, 15 B (15 of 15)

## Reflection

- **What I learned:** building AI dashboards needs more than attractive widgets: security, the right data sources, performance, cross-model evaluation and honest reporting matter just as much.
- **What was hard and how I got past it:** Claude picked text tools instead of the dashboard and the free-plan limits ruled out staging; I used the audit log to find the tool problem, then fixed the period logic, the test data and the missing tool registration.
- **What I will learn next on my own:** automated evaluation, because manual testing cannot replace it and the eval gate stays unverified without API credit.
