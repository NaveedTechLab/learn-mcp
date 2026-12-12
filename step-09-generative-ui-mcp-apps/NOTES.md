# Step 09 notes: Generative UI with MCP Apps

**Live MCP URL:** https://learn-mcp-step-09.qureshinaveedgiaic.workers.dev/mcp

## What I built

Three fixed screens (book lesson 20.10), React widgets built with the standard
`@modelcontextprotocol/ext-apps` APIs only (no `window.openai`), each bundled
into ONE self-contained HTML page and served as a `ui://` resource:

| Screen | `ui://` resource | Opened by | Calls back through the host |
| --- | --- | --- | --- |
| OrdersTable | `ui://stockroom/orders-table.html` | `list_orders` | `list_orders` (next / previous page, same filters) |
| SalesChart | `ui://stockroom/sales-chart.html` | `get_sales_summary` | `get_sales_summary` (by month / product / customer) |
| OrderForm | `ui://stockroom/order-form.html` | `open_order_form` (new, read-only) | `create_order` (the Record order button) |

- **Tool to screen:** `registerAppTool` writes `_meta.ui.resourceUri` on the
  three tools; `registerAppResource` serves the pages as
  `text/html;profile=mcp-app` (`src/widgets.ts`).
- **Build:** `npm run build:widgets` (`scripts/build-widgets.ts`) runs Vite +
  `vite-plugin-singlefile` per widget and writes `widgets/dist/widgets.ts`
  (git-ignored). `dev`, `test`, `typecheck` and `deploy` build first.
- **Sandbox:** the pages fetch nothing (all code inlined), so the resource asks
  for no domains: `csp: { connectDomains: [], resourceDomains: [] }`.
- **Theming:** `useHostStyles` applies the host's CSS variables and light/dark
  theme; every color has a `light-dark()` fallback (`widgets/shared/styles.css`).
- **Untrusted text:** customer names, cities and order numbers are rendered as
  text by React, never as HTML (lesson 20.7).
- **A text answer behind every screen (lesson 20.9):** each tool still returns a
  full text summary plus `structuredContent`, so a client with no screens works.
  `open_order_form` tells the model to ask for the details and call
  `create_order` if no form is shown.
- **Payload:** the order form gets names and prices only (at most 50 customers
  and 50 products, no emails); the chart gets at most 25 rows for products and
  customers. Each page is about 450 KB (React + the SDK); the Worker upload is
  1.1 MB gzipped.
- **Model context:** after an order is recorded, the form calls
  `app.updateModelContext` so the model knows what happened in the widget.
- **Tenant isolation:** the pages hold no company data. Every widget callback
  goes to `/mcp` with the user's own token, so the server resolves the company
  from the token and re-checks membership on every call, exactly like a call
  from the model.

## Resources

| What | Name | ID / note |
| --- | --- | --- |
| Worker | `learn-mcp-step-09` | secret `BETTER_AUTH_SECRET` only |
| D1 (auth only) | `learn-mcp-step-09-auth` | `17d16d27-03ae-46c4-9250-a27691d1fb33` |
| KV | `learn-mcp-step-09-kv` | `00130684b948413893c588247a4410fc` |
| Hyperdrive (shared, `neondb`) | `learn-mcp-step-09` | `24516631c1014f7cadc323d124fe6d2f`, caching off |
| Hyperdrive (dedicated, `stockroom_enterprise`) | `learn-mcp-step-09-enterprise` | `81e99013dadb471d91a55ed102fd9511`, caching off |
| Neon branches | `step-09` (Worker), `step-09-dev` (local) | both from `step-08`, no expiry; migrations 001-010 on all four databases |

`step-05-dev` was deleted in the Neon Console to stay under the Free plan's
10-branch limit.

Deployed companies:

| Company | Tier | Policies | Signed in from |
| --- | --- | --- | --- |
| A: "Naveed Qureshi's company" | shared (`neondb`) | standard | Claude |
| B: "Muhammed Naveed's company" | dedicated (`stockroom_enterprise`, set before seeding) | strict | ChatGPT |

Both seeded with 125 demo orders, policies embedded, 15 product descriptions embedded.

## Test results

- `npm test`: **127 / 127 passed** (twice in a row). New: `test/widgets.test.ts`
  (each screen tool names its `ui://` resource; the pages are self-contained,
  ask for no network and use no `window.openai`; every tool still answers in
  text) and 3 cross-tenant tests (the order form lists only the caller's
  customers and products; B's form can't order for A's customer; a replayed
  next-page cursor still shows only the caller's orders).
- `npm run typecheck`: clean (server and widgets).
- `npm run eval:retrieval:ci` (step 08's retrieval eval): PASS at the baseline
  (found 6, abstained 2).
- MCP Inspector against `npm run dev`: `list_orders` (125 match, next_cursor),
  `get_sales_summary` by month, `open_order_form` (13 customers, 16 products).

## Deployed tests (2026-12-08)

| Prompt | Claude (company A) | ChatGPT (company B) |
| --- | --- | --- |
| "Show me last month's orders" | OrdersTable, 10 orders, 307,850 | OrdersTable, same |
| "Chart our monthly sales for this year" | SalesChart, 11 months | SalesChart, 11 months |
| "I want to place a new order" | OrderForm, recorded SO-0127 (Gilgit Mountain Gear, in A's shared database) | OrderForm, recorded SO-0127 (Gujranwala Champions, in B's dedicated database) |
| "What did I just order?" | answered from the widget ("Check the app on screen") | answered with the order's lines |

Both widgets followed each host's dark theme (grey bars in Claude, blue in ChatGPT).

## Findings: Claude and ChatGPT differ

- **ChatGPT repeats the data under the widget.** It drew its own table, its own
  bar chart and summary cards below my widget. Claude wrote a short summary only.
- **ChatGPT added "PKR"** to every amount. My server never names a currency, so
  that was the model's guess.
- **The model's text after the form is out of date.** The widget showed "Order
  SO-0127 recorded", but the text under it still said "nothing is saved until
  you press Record order": that text came from `open_order_form`'s result, before
  the user filled in the form.
- **Order dates are UTC.** Orders recorded in the early hours of 8 December
  in Karachi are dated 2026-12-07, because the server uses UTC. Claude explained
  this itself.

## Practice

Practice: 1 A, 2 B, 3 C, 4 D, 5 A, 6 B, 7 D, 8 C, 9 B, 10 C

## Reflection

1. **What was hard and how I got past it:** The most difficult part was troubleshooting WSL, database connection issues, and Neon branch limits. I learned how to restart services, manage database branches carefully, and solve problems by checking errors step by step.
2. **What I learned:** I learned how MCP Apps widgets work, how to test them, and why security is important when displaying customer data. I also understood that different AI clients can behave differently, so testing in both Claude and ChatGPT is important.
3. **What I will learn next on my own:** I learned to keep tool responses small, use safe rendering for customer information, and test widgets with realistic data. In the future, I want to learn more about interactive dashboards, React, MCP Apps, and cross-platform AI application testing.
