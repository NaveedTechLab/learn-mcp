# Step 06 notes: Production Data Tools on Neon (Hyperdrive, Writes and Row-Level Security)

**Live MCP URL:** https://learn-mcp-step-06.qureshinaveedgiaic.workers.dev/mcp

## What I built

The step 05 sales server, copied into Worker `learn-mcp-step-06` with its own D1 (`learn-mcp-step-06-auth`), made production-ready.

| Piece | Where | What it does |
| --- | --- | --- |
| Neon branches | project `learn-mcp` | `step-06` (production, from `step-05`) and `step-06-dev` (development, from `step-06`), both set to never expire. Role passwords are per branch. |
| Two roles | `db/migrations/006_connector_role.sql` | `neondb_owner` owns the tables and runs migrations and the seed script. `stockroom_app` is the **connector** the Worker uses: created in SQL with `NOBYPASSRLS` (a role made in the Neon console joins `neon_superuser` and gets BYPASSRLS). It may only `SELECT` the business tables and `INSERT` into `orders`/`order_items`; no `UPDATE`, `DELETE`, `TRUNCATE` or schema changes. Its password is not in git: `npm run neon:connector -- dev\|prod` sets it from `.env`. |
| Hyperdrive | `wrangler.jsonc` binding `HYPERDRIVE` | Config `learn-mcp-step-06`, origin = `step-06` branch as `stockroom_app`, **query caching disabled** (`"caching": { "disabled": true }`). The Worker has no `DATABASE_URL`; its only secret is `BETTER_AUTH_SECRET`. Locally, `npm run dev` uses `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from the git-ignored `.env` (connector role on `step-06-dev`). |
| Row-level security | `db/migrations/007_row_level_security.sql` | `ENABLE` + `FORCE` on all 10 tables with an `org_id` (5 in `public`, 5 in `staging`). One policy per table, for all roles: `USING` and `WITH CHECK` `(org_id = current_setting('app.tenant_id', true))`. No company set means NULL, which matches no rows (fails closed). `TRUNCATE` revoked from everyone. `copy_demo_company` rewritten to set the company itself and revoked from `PUBLIC`. |
| `forTenant` | `src/db.ts` | The only way the tools reach the database: open a connection to Hyperdrive, `BEGIN` (`BEGIN READ ONLY` for read tools), `set_config('app.tenant_id', $1, true)` with the company from the verified token, run the queries, `COMMIT` (or `ROLLBACK` on any error). |
| New tools | `src/orders.ts`, `src/tools.ts` | `list_orders` (filters: date range, customer, product; keyset cursor pagination, newest first, plus the total count and revenue of all matches), `get_order`, `get_sales_summary` (totals by month, product or customer, reusing `answer_business_question`'s queries), `create_order` (validated with Zod; header and lines in one transaction; `unit_price` copied from `products.list_price` in SQL; `created_by` = user id from the token). |
| Kept from step 05 | | `describe_schema`, `answer_business_question`, `compare_designs`, `list_company_members`. Company only from the verified token, role re-read from D1 on every request, no tool takes a company or user id. |

## Pooling, and why Hyperdrive's cache is off

A Worker is short-lived and can't keep a connection between requests, so each tool call opened a new TCP and TLS connection to Neon (step 05). Hyperdrive keeps a pool of warm connections next to the database: the Worker's "connect" now goes to Hyperdrive, which hands it an already-open connection. That is faster and stops Neon running out of connections under load.

Query caching is off because a cache keys on the SQL text. Company A and company B run the same text (`... WHERE o.org_id = $1`, and the company is also set by `set_config` inside the transaction, which the cache can't see), so a cache could hand B the result it stored for A.

## Which check catches which bug

All three bugs are planted inside a transaction that is rolled back, in `test/matrix.test.ts`, so they never reach the code or the schema.

| Planted bug | Data matrix (tables) | Data matrix (tools) | Query check |
| --- | --- | --- | --- |
| 1. A policy with `WITH CHECK (true)` | **Caught**: as company B, inserting an order in company A's name succeeds | - | - |
| 2. A query run outside `forTenant` | - | **Caught**: with no company set, row-level security fails closed, so the company's own data disappears ("no tool showed any of my own data") | - |
| 3. A query with no `org_id` in its `WHERE` | Not caught | **Not caught**: row-level security still hides company A's rows, so the result looks clean | **Caught**: the query check runs every query as a role that bypasses row-level security (the test database's superuser) with company B set; only the query's own `org_id` filter protects it, and the missing filter shows A's customers |

Also checked: a policy with **no** `WITH CHECK` at all does not leak, because Postgres then checks new rows with `USING`.

The query check also runs every real query behind the tools (all 10 business questions, 4 comparisons, `list_orders` with and without filters, `get_order`, 3 summaries, `create_order`) in both directions and finds nothing.

## Lesson 19.10: gaps row-level security doesn't cover

- **The company in every key**: every primary and foreign key starts with `org_id` (from step 05).
- **Identical "not found"**: `get_order` for another company's order and for an order that doesn't exist give the same message; `create_order` with another company's customer or product says "not found" the same way. Tested.
- **No `SECURITY DEFINER` function, non-`security_invoker` view or materialized view** the connector can reach, and the connector can't execute `copy_demo_company`. Tested from the catalog.
- **No `TRUNCATE`** for either role (row-level security doesn't apply to it). Tested from the table ACLs.
- **Hyperdrive query caching off.**
- **No rows in logs**: errors are logged as code and message only; tool errors shown to the model never include rows.

## Test results

**Automated:** 64 Vitest tests in the Workers runtime pass (`npm test`), against a real Postgres 17 the test run owns (Docker, `npm run test:db:start`), with the real migrations, the real connector role and the real policies. The Worker under test connects through the `HYPERDRIVE` binding as `stockroom_app`. Files: `security.test.ts` (role, rights, RLS on every table, fail closed, `set_config` ends with the transaction, no TRUNCATE), `matrix.test.ts` (data matrix, planted bugs, query check), `orders.test.ts` (paging, filters, summary, create, rollback), `sales.test.ts` and `auth.test.ts` (from step 05).

**On Neon, as `stockroom_app` (step-06-dev):** with no company set, 0 orders; with `demo-stockroom` set, 125 orders and 0 of any other company; `TRUNCATE orders` and `CREATE TABLE` refused (42501).

**MCP Inspector (local, `step-06-dev`):** `list_orders` 125 matching, 5 per page with a cursor; filter "Karachi" 40 orders, 516,500 (matches step 05's `best_customers`); `get_sales_summary` by customer, Lahore Traders Ltd first with 932,050; `create_order` SO-0126, 2 x 4,950 = 9,900, and on Neon the row has `created_by` set and `unit_price` 4,950.

**Claude (claude.ai, deployed):** see `claude-paging.png` and `claude.png` (`claude-full.png` is the uncropped order screenshot).
- "Show my latest 5 orders, then show me the next page": two `list_orders` calls, the second with the cursor; page 1 SO-0126 to SO-0117, page 2 SO-0116 to SO-0112, no overlap; 126 orders, 3,976,750.
- "Give me a sales summary by customer for November 2026, top 3": 10 orders, 307,850; Karachi Sports Mart 66,000, Lahore Traders Ltd 61,350, Hyderabad Games Centre 54,300.
- "Record an order for Karachi Sports Mart: 2 Cricket Bat (English Willow) and 1 Hockey Stick (Composite)": SO-0126, 17,100. Then SO-0127 for Lahore Traders Ltd, 3 x 4,950 = 14,850, and `get_order` showed it back.
- Before the company was seeded, every tool answered with an empty result and `create_order` said the customer was not found: an empty company sees nothing of anyone else's.

**ChatGPT (deployed, same step 06 account and company):** see `chatgpt-paging.png` and `chatgpt.png`.
- "Show my latest 5 orders, then show me the next page": page 1 SO-0127 to SO-0118, page 2 SO-0117 to SO-0113, no overlap; 127 matching orders; it offered page 3.
- "Give me a sales summary by customer for November 2026, top 3": the same figures as Claude (10 orders, 307,850; Karachi Sports Mart 66,000, Lahore Traders Ltd 61,350, Hyderabad Games Centre 54,300).
- "Record an order for Karachi Sports Mart: 2 Cricket Bat (English Willow) and 1 Hockey Stick (Composite)": SO-0128, 17,100, and "Show me that new order" returned it.
- Both clients numbered new orders in sequence (SO-0126, SO-0127 in Claude, SO-0128 in ChatGPT) against the same company: the order-number lock and the company scope work across clients.

**Hyperdrive:** Cloudflare dashboard > Hyperdrive > `learn-mcp-step-06` > Metrics shows the queries from the Claude and ChatGPT calls, so the deployed Worker reaches Neon through Hyperdrive (it has no other way: there is no `DATABASE_URL` secret).

## Findings

- **Tests passed, but Claude couldn't page.** The first version of `list_orders` put `next_cursor` only in `structuredContent`, and the text said "pass next_cursor" without the value. Claude shows the model the text, so it never got the cursor; it worked around it with a date filter and told me to fix the server. The fix puts the cursor value in the text too, with a test for it. Lesson: a passing test suite doesn't prove what the model actually sees; test in the real client.
- **FORCE applies to the owner too.** With `FORCE ROW LEVEL SECURITY`, even the seed script would see no demo rows, so `copy_demo_company` now reads as the demo company and writes as the target company through `set_config`, inside one transaction.
- **The connector can't read the 1NF/2NF staging tables at all**, so the data matrix skips them (safe by privilege) and `security.test.ts` pins those rights.
- **`.env` setup**: the pasted Neon strings lost their `postgresql:` prefix and used the `-pooler` host with `sslmode=require`; they were switched to the direct host with `sslmode=verify-full`. Database strings live in `.env`, not `.dev.vars`, so the local Worker never sees the owner's connection string.
- **Docker Desktop**: its data disk on `E:\dokers\DockerDesktopWSL` carried a stale virtual-machine permission, so WSL failed with `MountDisk/HCS/E_ACCESSDENIED` even after a restart. Granting the "Virtual Machines" group (`*S-1-5-83-0`) full control on that folder, then `wsl --shutdown`, fixed it.

Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B

## Reflection

- **What I learned:** I learned that passing tests does not always mean a system is working correctly. The pagination bug taught me to check how data is actually returned to Claude, especially the difference between text content and structured content. I also learned the importance of multi-tenant security and proper testing. An empty company seeing no other company's data and a connector being denied access to staging tables are examples of safe behavior, not necessarily failures.
- **What was hard, and how I got past it:** The most difficult part was troubleshooting Docker, WSL permissions, and database connection strings. I learned that checking error messages carefully and fixing the root cause is better than repeatedly restarting services.
- **What I will learn next on my own:** I will learn more about database security, Row-Level Security (RLS), and how to protect customer data from unauthorized access. I will practice Hyperdrive, database connection pooling, transactions, and pagination to make applications faster and more reliable. I will learn how to test multi-tenant applications, manage secure credentials, and identify hidden bugs before deploying projects to production.
