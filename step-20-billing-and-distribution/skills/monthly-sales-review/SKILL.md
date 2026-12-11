---
name: monthly-sales-review
description: Prepare a monthly sales review for the signed-in company from its own Stockroom sales data, with a chart, the orders behind it, and a short written summary with recommendations. Use when the user asks for a monthly sales review, a month-end report, "how did we do last month?", or a summary of one month's sales.
metadata:
  version: "1.1.0"
  owner: stockroom
---

# Monthly sales review

A short, repeatable review of ONE month of the user's own company sales. Every
number comes from a tool result: never add up, average or estimate figures
yourself. If a number you want isn't in a tool result, say it isn't available.

All the tools below are already limited to the user's own company. Never ask
the user for a company name or ID, and never compare with another company.

## 1. Pick the month

- If the user named a month, use it. If they said "last month", use the
  calendar month before today's date. Otherwise ask which month they mean.
- Work out the first and last day of that month as YYYY-MM-DD (`from`, `to`).
- If the company has a playbook (the `company-playbook` skill or the
  `get_company_playbook` tool), read it now: its targets and sign-off steps
  shape steps 4 and 5.

## 2. Pull the numbers (three calls, in this order)

1. `get_company_settings`: the currency, the large-order threshold and the
   month the financial year starts. Use this currency for every amount.
2. `get_sales_summary` with `group_by: "month"`, `from` = three months before
   the review month's first day, `to` = the review month's last day. This
   shows the chart and gives the review month and the two months before it,
   so you can describe the trend.
3. `get_sales_summary` with `group_by: "product"`, `from` and `to` = the
   review month, `limit: 5`: the top products of the month.

Optional, only if they help answer what the user asked:

- `get_sales_summary` with `group_by: "customer"` for the month's top customers.
- `list_orders` with the month's `from` and `to` to show the orders as a
  table, for example when the user wants to see the large orders.
- `answer_business_question` with `lapsed_customers` (customers with no order
  in 90 days) or `repeat_customers`, when recommending follow-ups.

## 3. Choose the screens

- Step 19: if the user wants an overview rather than the full review (for
  example "how did we do last month?" with no request for a write-up), show
  ONE `show_sales_dashboard` call with `period: "last_month"` and the panels
  `kpis`, `trend` and `top_products` instead of separate charts.

- One chart is enough: the month-by-month `get_sales_summary` call in step 2.
  Do not call it again just to redraw the same chart.
- Show a table (`list_orders`) only when the user wants to see individual
  orders. See `references/widgets.md` for which screen fits which question.
- The screens already show the data, so don't repeat whole tables in your text.

## 4. Write the review

Keep it under 200 words, in this order:

1. **Headline**: the month's revenue and orders, and the change from the month
   before, as given by the tools (state both numbers; don't compute a
   percentage unless a tool gave it).
2. **What drove it**: the top products (and customers, if you fetched them).
3. **Against target**: only if the company playbook gives a target for this
   period. Quote the target as the playbook states it.
4. **Recommendations**: two or three concrete next steps, each tied to a number
   above (for example a lapsed customer to call, a product to restock).

## 5. Sign-off

If the company playbook lists sign-off steps, end with them as a checklist for
the user to do. You don't do them yourself: they are steps for people.

## Rules that always hold

- Read-only: this review never creates, changes or deletes anything. If the
  user asks to record an order during the review, use `open_order_form` and
  follow that tool's own rules.
- If a tool returns no sales for the month, say so plainly and stop; don't
  invent a review.
