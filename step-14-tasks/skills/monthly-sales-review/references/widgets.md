# Which screen for which question

Read this only when you are unsure which screen to show during a review.

| The user wants to... | Call | Screen |
| --- | --- | --- |
| see the trend over several months | `get_sales_summary`, `group_by: "month"` | bar chart, one bar per month |
| know the best products or customers | `get_sales_summary`, `group_by: "product"` or `"customer"`, `limit` 5 to 10 | bar chart, top first |
| look at individual orders | `list_orders` with `from` and `to` (and `customer` or `product` to narrow) | table with paging |
| see one order's lines | `get_order` | no screen, text only |
| record a new order | `open_order_form` | order form |

- The chart has buttons to switch between month, product and customer, so the
  user can explore without another call from you.
- Clients that show no screens still get the full answer in each tool's text.
  Write the review so it reads well without the screens too.
