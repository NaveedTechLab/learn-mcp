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

The other 14 prompts are not run yet: they need API credit or another manual session.

**Fix made from the evidence:** after Claude run 1, one line was added to the server
instructions (`src/untrusted.ts`): for overview questions, call `show_sales_dashboard` once
instead of several summary or business-question calls. In run 2, Claude used the dashboard
for d04 and kept the chart for d01 (an acceptable overlap).
