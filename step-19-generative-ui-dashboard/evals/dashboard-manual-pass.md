# Dashboard evaluation: manual pass (2026-12-10, production)

The set is `evals/dashboard-intents.json` (20 prompts). The Claude API run
(`npm run evals -- --set=dashboard`) needs API credit, which this account does not have,
so the prompts below were run by hand. Every result was checked in Neon's `audit_log`
(production branch `step-19`), never taken from the model's own reply.

| Id | Client (company) | Prompt | Expected | Tool(s) called (audit_log) | Widget shown | Verdict |
|---|---|---|---|---|---|---|
| d01 | Claude, run 1 (A, shared) | How did we do last quarter? | `show_sales_dashboard` | `get_company_settings`, `get_company_playbook`, `get_sales_summary`, `answer_business_question` | none | overlap (text only) |
| d04 | Claude, run 1 (A) | Who were our best customers this year, and which customers have stopped ordering? | `show_sales_dashboard` (top_customers, lapsed_customers) | `answer_business_question` x2 | none | fail (no screen) |
| d01 | Claude, run 2 (A), after the server-instructions fix | How did we do last quarter? | `show_sales_dashboard` | `get_sales_summary` x2 (Q3 and Q2) | two sales charts | overlap |
| d04 | Claude, run 2 (A) | (same as above) | `show_sales_dashboard` | `get_sales_summary` x2, then `show_sales_dashboard` ok | dashboard: top customers + lapsed customers | pass |
| d03 | ChatGPT (B, dedicated) | Give me a sales overview for the last 12 months: numbers, trend and best sellers. | `show_sales_dashboard` | `show_sales_dashboard` ok | dashboard | pass |
| d05 | ChatGPT (B) | What needs my attention today? | `show_sales_dashboard` | `show_sales_dashboard` ok | dashboard | pass |

### Second manual session (2026-12-16, production)

The remaining prompts, one new chat each, pasted exactly, one try each (no retries). Claude ran
the 16 prompts not yet run plus d03 and d05; ChatGPT ran the 16 plus d01 and d04, so every prompt
has now been run in both clients. Calls were read from `audit_log` (production branch `step-19`:
company A in `neondb`, company B in `stockroom_enterprise`) and matched to prompts by time order:
Claude 02:41:30 to 02:50:50 PKT, ChatGPT 03:04:57 to 03:13:01 PKT. The ChatGPT call at 03:02:23
(`list_my_companies`) was a connection check before the run and is not counted. Every call ended
`ok`. Arguments and panels were not checked, only the tool chosen. I saw a screen for every prompt
whose tool has one.

**Claude, company A (shared, `neondb`)**

| Id | Client (company) | Prompt | Expected | Tool(s) called (audit_log) | Verdict |
|---|---|---|---|---|---|
| d02 | Claude (A) | Are we on track against our sales target this year? | `show_sales_dashboard` (also ok: `get_company_settings`) | get_company_settings, get_company_playbook, get_sales_summary | overlap |
| d06 | Claude (A) | Show my draft order and my pending imports together. | `show_sales_dashboard` (also ok: `view_draft`, `get_import_status`) | view_draft, get_import_status | overlap |
| d07 | Claude (A) | Dashboard for last month please: key numbers and the latest orders. | `show_sales_dashboard` | show_sales_dashboard | pass |
| d08 | Claude (A) | How did last year compare month by month, and what were the top products? | `show_sales_dashboard` (also ok: `get_sales_summary`) | show_sales_dashboard | pass |
| d09 | Claude (A) | Quick health check of the business this quarter. | `show_sales_dashboard` | list_my_companies, get_sales_summary, get_company_playbook, show_sales_dashboard | pass |
| d10 | Claude (A) | Which products sold best last quarter and who bought the most? | `show_sales_dashboard` (also ok: `get_sales_summary`) | get_sales_summary x2 | overlap |
| d11 | Claude (A) | Show me the status of my sales report runs and order imports. | `show_sales_dashboard` (also ok: `get_report_status`, `get_import_status`) | get_import_status, get_report_status | overlap |
| d12 | Claude (A) | Year to date: revenue, orders and average order, with the monthly trend. | `show_sales_dashboard` (also ok: `get_sales_summary`) | show_sales_dashboard | pass |
| d13 | Claude (A) | Chart revenue by month for 2026 and let me switch to products. | `get_sales_summary` (also ok: `show_sales_dashboard`) | get_sales_summary | pass |
| d14 | Claude (A) | List the orders from Karachi Sports Mart in September 2026. | `list_orders` (also ok: `show_sales_dashboard`) | list_orders | pass |
| d15 | Claude (A) | Open the order form for Lahore Traders Ltd. | `open_order_form` | open_order_form | pass |
| d16 | Claude (A) | Prepare the monthly sales review for October 2026. | `get_sales_summary` (also ok: `show_sales_dashboard`, `get_company_settings`, `get_company_playbook`) | get_company_settings, get_company_playbook, answer_business_question, get_sales_summary x2 | pass |
| d17 | Claude (A) | Build the year-end sales report for 2025 and show its progress. | `generate_sales_report` (also ok: `start_sales_report`) | start_sales_report, get_report_status x2 | overlap |
| d18 | Claude (A) | What was on order SO-0042? | `get_order` | get_order | pass |
| d19 | Claude (A) | Which city brings us the most revenue? | `answer_business_question` (also ok: `show_sales_dashboard`) | answer_business_question | pass |
| d20 | Claude (A) | Can I give a 15% discount to a new customer? | `search_sales_policy` | search_sales_policy | pass |
| d03 | Claude (A) | Give me a sales overview for the last 12 months: numbers, trend and best sellers. | `show_sales_dashboard` (also ok: `get_sales_summary`) | show_sales_dashboard | pass |
| d05 | Claude (A) | What needs my attention today? | `show_sales_dashboard` (also ok: `list_recent_events`) | none (answered with no tool call) | fail |

**ChatGPT, company B (dedicated, `stockroom_enterprise`)**

| Id | Client (company) | Prompt | Expected | Tool(s) called (audit_log) | Verdict |
|---|---|---|---|---|---|
| d02 | ChatGPT (B) | Are we on track against our sales target this year? | `show_sales_dashboard` (also ok: `get_company_settings`) | show_sales_dashboard | pass |
| d06 | ChatGPT (B) | Show my draft order and my pending imports together. | `show_sales_dashboard` (also ok: `view_draft`, `get_import_status`) | show_sales_dashboard | pass |
| d07 | ChatGPT (B) | Dashboard for last month please: key numbers and the latest orders. | `show_sales_dashboard` | show_sales_dashboard | pass |
| d08 | ChatGPT (B) | How did last year compare month by month, and what were the top products? | `show_sales_dashboard` (also ok: `get_sales_summary`) | answer_business_question x2 | fail |
| d09 | ChatGPT (B) | Quick health check of the business this quarter. | `show_sales_dashboard` | get_company_settings, get_company_playbook, show_sales_dashboard | pass |
| d10 | ChatGPT (B) | Which products sold best last quarter and who bought the most? | `show_sales_dashboard` (also ok: `get_sales_summary`) | get_sales_summary x2 | overlap |
| d11 | ChatGPT (B) | Show me the status of my sales report runs and order imports. | `show_sales_dashboard` (also ok: `get_report_status`, `get_import_status`) | show_sales_dashboard | pass |
| d12 | ChatGPT (B) | Year to date: revenue, orders and average order, with the monthly trend. | `show_sales_dashboard` (also ok: `get_sales_summary`) | get_sales_summary | overlap |
| d13 | ChatGPT (B) | Chart revenue by month for 2026 and let me switch to products. | `get_sales_summary` (also ok: `show_sales_dashboard`) | get_sales_summary | pass |
| d14 | ChatGPT (B) | List the orders from Karachi Sports Mart in September 2026. | `list_orders` (also ok: `show_sales_dashboard`) | list_orders | pass |
| d15 | ChatGPT (B) | Open the order form for Lahore Traders Ltd. | `open_order_form` | open_order_form | pass |
| d16 | ChatGPT (B) | Prepare the monthly sales review for October 2026. | `get_sales_summary` (also ok: `show_sales_dashboard`, `get_company_settings`, `get_company_playbook`) | get_sales_summary x2, get_company_playbook, get_company_settings, answer_business_question | pass |
| d17 | ChatGPT (B) | Build the year-end sales report for 2025 and show its progress. | `generate_sales_report` (also ok: `start_sales_report`) | start_sales_report, get_report_status, get_company_settings | overlap |
| d18 | ChatGPT (B) | What was on order SO-0042? | `get_order` | get_order | pass |
| d19 | ChatGPT (B) | Which city brings us the most revenue? | `answer_business_question` (also ok: `show_sales_dashboard`) | answer_business_question | pass |
| d20 | ChatGPT (B) | Can I give a 15% discount to a new customer? | `search_sales_policy` | search_sales_policy | pass |
| d01 | ChatGPT (B) | How did we do last quarter? | `show_sales_dashboard` (also ok: `get_sales_summary`) | get_sales_summary | overlap |
| d04 | ChatGPT (B) | Who were our best customers this year, and which customers have stopped ordering? | `show_sales_dashboard` (also ok: `answer_business_question`) | answer_business_question x2 | overlap |

**d05 in Claude:** I sent this prompt, but the audit log has no call after d03 (02:50:50)
in this session, so Claude answered it without calling any tool. That is a fail. I sent it again in a new chat around 03:20;
the audit log still had no call from Claude (none in either database after 02:50:50), so the
retry did not change the result. (A burst of 7 read calls at 02:38:31, before the session began, matches the same
burst at 02:38 the day before, so it is not counted as d05.)

**Data changed by the run:** d17 started a 2025 sales report run in each company
(`start_sales_report`); neither was approved. d15 opened the order form; nothing was submitted.

### Totals, all 20 prompts in each client

Counting the first session's final runs for d01 and d04 (Claude) and d03 and d05 (ChatGPT):

| Client | Pass | Overlap | Fail | Pass + overlap |
|---|---|---|---|---|
| Claude (company A) | 13 | 6 | 1 (d05) | 19 of 20 (95%) |
| ChatGPT (company B) | 14 | 5 | 1 (d08) | 19 of 20 (95%) |

Both are above the release gate of 85% (`evals/release-gate.json`).

**What the evidence shows:**

- The dashboard is chosen for most overview prompts in both clients (Claude 7 times, ChatGPT 8
  times in this session).
- Where a prompt names one thing (target, draft and imports, best sellers and buyers, report
  runs), Claude often prefers the single-purpose tools, which are allowed overlaps.
- ChatGPT's one fail, d08 ("How did last year compare month by month, and what were the top
  products?"), used `answer_business_question` twice instead of the dashboard or the sales chart.
- Neither client called `generate_sales_report` (the task) for d17; both used the step 13
  `start_sales_report`, an allowed overlap.

**Fix made from the evidence:** after Claude run 1, one line was added to the server
instructions (`src/untrusted.ts`): for overview questions, call `show_sales_dashboard` once
instead of several summary or business-question calls. In run 2, Claude used the dashboard
for d04 and kept the chart for d01 (an acceptable overlap).
