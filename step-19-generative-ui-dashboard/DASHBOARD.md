# The intent-driven sales dashboard (step 19)

A manager asks in plain language; the model picks the screen and the server
fills it with live data for the caller's company. This is book lesson 20.10's
**approved parts** design: the model chooses and combines parts from a fixed
library, and never writes HTML.

## Architecture

```
user intent ──> model ──> show_sales_dashboard { period, panels[1..4] }
                              │  company and user from the verified token only
                              ├─ Neon (one RO transaction, RLS):  kpis, trend, top_products,
                              │                                  top_customers, orders, lapsed_customers,
                              │                                  imports (queue writes), reports (Workflow writes)
                              ├─ UserState Durable Object:        draft
                              └─ KV-cached company settings:      currency, monthly target
                         ──> structuredContent (≤ 10 rows a panel) + text summary
                         ──> ui://stockroom/sales-dashboard.html draws the panels with
                             widgets/shared/components.tsx (KpiCard, BarChart, DataTable, StatusList, Panel)
```

- **Widget library** (`widgets/shared/components.tsx`): `Panel`, `KpiCard`/`KpiRow`,
  `BarChart`, `DataTable`, `StatusList`. One set of props and the host's theme for every
  screen. The sales chart uses `BarChart` and `DataTable` too. The order form stays its
  own screen (`open_order_form`), and the task status screen stays the report screen.
- **Fixed screens stay** for focused jobs: `get_sales_summary` (one chart that switches
  grouping), `list_orders` (paged table), `open_order_form` (form), task status (report).
- **Governance:** read-only annotations; no company or user input; every panel runs in
  the caller's tenant transaction; names render as React text; at most 4 panels and 10
  rows each; the period buttons call the tool again as the same user.

## Ten example intents

| # | The user says | Tool (and skill) | Panels or widget |
|---|---|---|---|
| 1 | "How did we do last quarter?" | `show_sales_dashboard` | `last_quarter`: kpis, trend, top_products |
| 2 | "Are we on target this year?" | `show_sales_dashboard` | `year_to_date`: kpis, trend |
| 3 | "Who are our best customers this year, and who stopped ordering?" | `show_sales_dashboard` | `year_to_date`: top_customers, lapsed_customers |
| 4 | "What needs my attention today?" | `show_sales_dashboard` | draft, imports, reports, lapsed_customers |
| 5 | "Show my draft order and my pending imports" | `show_sales_dashboard` | draft, imports |
| 6 | "Give me a sales overview for the last 12 months" | `show_sales_dashboard` | `last_12_months`: kpis, trend, top_products, top_customers |
| 7 | "Prepare the monthly sales review for October" | `monthly-sales-review` skill → `get_sales_summary` | sales chart (month, then product) |
| 8 | "Show me the orders from Karachi in September" | `list_orders` | orders table with paging |
| 9 | "Record a new order for Lahore Sports" | `open_order_form` | order form |
| 10 | "How is the year-end report going?" | `get_report_status` (or `show_sales_dashboard` reports) | task status, or the reports panel |

The 20-prompt evaluation set is `evals/dashboard-intents.json`; the results of running
it in Claude and ChatGPT are in `evals/dashboard-manual-pass.md`.
