# Which screen for which question

Read this only when you are unsure which screen to show during a review.

| The user wants to... | Call | Screen |
| --- | --- | --- |
| a quick overview of a period (numbers, trend, top sellers) | `show_sales_dashboard` with the period and `kpis`, `trend`, `top_products` | dashboard |
| know how they are doing against target | `show_sales_dashboard` with `kpis` (it shows the target) | dashboard |
| see best customers and who stopped ordering | `show_sales_dashboard` with `top_customers`, `lapsed_customers` | dashboard |
| see what is waiting on them (draft, imports, reports) | `show_sales_dashboard` with `draft`, `imports`, `reports` | dashboard |
| see the trend over several months, and switch grouping | `get_sales_summary`, `group_by: "month"` | bar chart, one bar per month |
| know the best products or customers | `get_sales_summary`, `group_by: "product"` or `"customer"`, `limit` 5 to 10 | bar chart, top first |
| look at individual orders | `list_orders` with `from` and `to` (and `customer` or `product` to narrow) | table with paging |
| see one order's lines | `get_order` | no screen, text only |
| record a new order | `open_order_form` | order form |

- Pick at most four dashboard panels, only the ones the question needs.
- The chart has buttons to switch between month, product and customer, and the
  dashboard has buttons to switch the period, so the user can explore without
  another call from you.
- Clients that show no screens still get the full answer in each tool's text.
  Write the review so it reads well without the screens too.
