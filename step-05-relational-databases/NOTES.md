# Step 05 notes: Relational Databases and Normal Forms with Neon

**Live MCP URL:** https://learn-mcp-step-05.qureshinaveedgiaic.workers.dev/mcp

## What I built

The step 04 server (Worker `learn-mcp-step-05`, its own D1 `learn-mcp-step-05-auth`), now backed by **Neon Postgres** for business data. D1 still holds auth data only. The KV notes tools, `note://` resources, the `summarize_notes` prompt and the `NOTES` binding are gone.

| Piece | Where | What it does |
| --- | --- | --- |
| Neon project | `learn-mcp`, AWS Singapore, Postgres 17 | Branch `step-05` (what the deployed Worker uses) and `step-05-dev` (made from it, for experiments). Both set to never expire. |
| Connection | `src/db.ts` | `pg` (node-postgres). One `Client` per use, closed afterwards, with an `error` listener so a dropped connection is logged instead of crashing the request. `DATABASE_URL` is a Wrangler secret (and in `.dev.vars` locally). Step 6 adds Hyperdrive. |
| Migrations | `db/migrations/001` to `005`, `scripts/migrations.ts` | Numbered SQL files. The runner records each file in `public.schema_migrations` with a SHA-256 checksum, runs each new file in its own transaction, skips applied ones, and stops if an applied file was edited. `npm run neon:migrate` (dev) and `npm run neon:migrate:prod` (step-05). |
| Fixed SQL | `src/sales.ts` | Every query the tools can run. `$1` is always the caller's company; every join also matches `org_id`. |
| Tools | `src/tools.ts` | `describe_schema`, `answer_business_question` (10 named questions, optional `period` "YYYY" or "YYYY-MM", `limit` 1 to 25), `compare_designs` (4 checks), plus step 4's `list_company_members`. All `readOnlyHint: true`. No tool takes SQL, a table, a company or a user. |
| Demo data | migration 001, `copy_demo_company()` (migration 005) | The spreadsheet belongs to the company `demo-stockroom`, which nobody can sign in to. `npm run neon:seed-company -- <orgId> [--prod]` copies it into a real company and never overwrites. |
| Tests | `test/*.test.ts`, `test/test-db.ts` | 34 Vitest tests in the Workers runtime against a **real Postgres the test run owns** (Docker `postgres:17-alpine` on 127.0.0.1:55432, `npm run test:db:start`): each run drops and recreates `learn_mcp_step05_test` and applies the migrations. No mocks. |

## The flat spreadsheet and its anomalies

`staging.flat_sales`: 245 rows, one per order line, a year of sales (1 Dec 2025 to 30 Nov 2026, orders SO-0001 to SO-0125) for a sports-goods distributor. The customer's name, email and city and the product's name, category and price repeat on every row. Queries are in `db/queries/anomalies.sql`; results from the `step-05-dev` branch:

- **Update anomaly.** Karachi Sports Mart moved, and only some rows were updated: 20 rows say Karachi, 20 say Hyderabad. The same thing happened to a name (Lahore Traders vs Lahore Traders Ltd, same email) and a category (CRK is "Cricket" on most rows, "Cricket Gear" on others, 70 rows).
- **Insert anomaly.** A new product (Hockey Stick (Composite)) or a new customer (Bahawalpur Sports Corner) can't be added without inventing an order, because every row *is* an order line.
- **Delete anomaly.** Gilgit Mountain Gear and the Snooker Cue appear on one row only (SO-0125). Deleting that cancelled order would delete the only record that the customer and the product exist.
- **1NF problem.** 4 rows hold several values in one cell (`'Yoga Mat; Skipping Rope'`, quantities `'10; 24'`), so `SUM` can't read them: the flat total misses PKR 97,300.

## 1NF, 2NF and 3NF, one form at a time

**1NF (migration 002): one value per cell, no repeating groups.**
Breaks it: `product`, `category_code`, `unit_price`, `quantity` hold lists in 4 rows.
Fix: `staging.sales_1nf`. `unnest()` walks the four lists side by side, so the 2nd product gets the 2nd price and quantity. Values get real types (`numeric(10,2)`, `integer`). 245 rows become 250. Key: `(org_id, order_no, product_name)`.

**2NF (migration 003): every non-key column depends on the whole key.**
Breaks it: with the key `(org_id, order_no, product_name)`, `order_date` and the customer columns depend on the order alone, and `category_code`/`category_name` depend on the product alone. Only `quantity` and `unit_price` need both.
Fix: three tables: `staging.orders_2nf` (one row per order, 125), `staging.products_2nf` (one per product, 15), `staging.order_lines_2nf` (one per product on an order, 250). Decisions written in the migration: the category name used most often, and the most recent sale price as the list price.

**3NF (migration 004): no column depends on another non-key column.**
Breaks it: in `orders_2nf`, the customer's name and city depend on `customer_email`, not on the order (Karachi's city can still disagree across orders). In `products_2nf`, `category_name` depends on `category_code`, not on the product.
Fix: the final tables `categories`, `products`, `customers`, `orders`, `order_items`. Each customer is found by email and keeps the name and city from their most recent order (recorded in the migration so a person can check it). Then the insert anomaly is fixed: the new product and the new customer go in with no orders.

**The copy kept on purpose.** `order_items.unit_price` repeats a price that `products.list_price` also holds, which breaks 3NF deliberately: a sale's price must not change when the catalog changes. The Cricket Bat's list price rose from 4,500 to 4,950 on 1 June 2026, and older lines still show 4,500 (the `price_changes` question shows it).

**Tenancy in the keys (book lesson 19.7).** Every table has `org_id`, the company is the first column of every primary key, and every foreign key includes `org_id`. So two companies can both have `customer_id = 1`, and an order in one company can't point at another company's customer: the database rejects it (tested). Constraints: `NOT NULL` everywhere, `CHECK` (price ≥ 0, quantity > 0, code `^[A-Z]{3}$`, order number `^SO-[0-9]{4,}$`, email shape), `UNIQUE (org_id, email)`, `(org_id, code)`, `(org_id, name)`, `(org_id, order_no)`.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "contains"
    products ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        int category_id PK
        text code UK "unique per org"
        text name
    }
    products {
        text org_id PK
        int product_id PK
        text name UK "unique per org"
        int category_id FK "(org_id, category_id)"
        numeric list_price "today's price"
    }
    customers {
        text org_id PK
        int customer_id PK
        text name
        text email UK "unique per org"
        text city
    }
    orders {
        text org_id PK
        int order_id PK
        text order_no UK "unique per org"
        int customer_id FK "(org_id, customer_id)"
        date order_date
    }
    order_items {
        text org_id PK
        int order_id PK "FK (org_id, order_id), on delete cascade"
        int product_id PK "FK (org_id, product_id)"
        int quantity
        numeric unit_price "copy on purpose: price paid then"
    }
```

## Test results

- `npm run typecheck`: passes. `npm test`: **34/34** (3 files: auth and tenant isolation, sales tools, CIMD fetcher).
- Migrations: ran cleanly on `step-05-dev`, then on the fresh `step-05` branch; a second run applies nothing ("Applied 0, already applied 5").
- MCP Inspector (local, dev branch): all four tools work; `period: "2026-13"` is refused with a clear validation error.
- Deployed: `/` answers, `/mcp` without a token gives 401, steps 01 to 04 still answer.
- **Claude** (`claude.png`): all five prompts used the live tools (schema, top 3 customers for 2026, monthly revenue chart, price changes, the Karachi two-cities comparison).
- **ChatGPT** (`chatgpt.png` is a readable crop of the schema answer and the top 3 customers; `chatgpt-full.png` is the whole chat): same numbers as Claude. 2026 top 3: Lahore Traders Ltd PKR 794,250 (21 orders), Karachi Sports Mart PKR 476,600 (37 orders, Hyderabad), Abbottabad Active PKR 419,500 (8 orders). Monthly revenue Dec 2025 to Nov 2026 totals PKR 3,959,650 from 125 orders; November 2026 is PKR 307,850 (also seen in the Inspector).

## Findings

- **More orders is not more revenue.** I predicted Karachi Sports Mart (most orders) would be the best customer. The test failed: Lahore Traders Ltd places fewer, bigger orders. I checked it with a direct SQL query before changing the test (practice question 10's lesson).
- **PowerShell 5.1 corrupts piped secrets.** `$value | npx wrangler secret put DATABASE_URL` uploaded extra characters, and every tool call failed with "could not be reached". `wrangler tail` showed `proxy request failed, cannot connect to the specified address`. Re-uploading with Git Bash `printf '%s' "$URL" | npx wrangler secret put DATABASE_URL` fixed it. The tool's clear error worked as designed: Claude said nothing had changed and did not invent numbers.
- **Neon passwords are per branch.** Resetting `neondb_owner`'s password on `step-05-dev` did not change it on `step-05`. Each branch needed its own reset (the old password had shown in a terminal output, so both were reset).
- **A stale client in the Inspector.** It reused step 4's `client_id` for `localhost:8787`, and step 5's new D1 answered `invalid_client`. "Clear OAuth State" made it register again.
- **ChatGPT invented example rows.** Asked about Karachi Sports Mart's two cities, it called `compare_designs` and got the cities right, but illustrated them with order numbers SO-1001 to SO-1003 that don't exist (ours are SO-0001 to SO-0125). Claude stuck to the tool result. Worth checking any "for example" table against the data.
- **The design makes data consistent, not correct.** Both models pointed out that the customers table says Hyderabad for Karachi Sports Mart because we chose "most recent order wins"; a person should confirm it with the customer.
- **Auto-delete on Neon branches.** The new-branch form defaulted to "auto-delete after 1 day"; it had to be turned off, or the graded step's database would have disappeared.

Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C

## Reflection

- **What was hard, and how I got past it:** The most difficult part for me was setting up Docker and Neon because I faced connection issues, password problems, and migration errors. I learned to troubleshoot these issues step by step.
- **What I learned:** I learned the importance of keeping passwords secure, managing different Neon branch credentials, and checking deployment logs to find the real cause of errors. I also learned not to trust assumptions or AI-generated examples blindly. Checking actual database records with SQL helped me find the correct results and understand my data better.
- **What I will learn next on my own:** I will learn more about SQL queries, database relationships, and how to analyze sales data accurately. I will practice Docker, Neon database branches, migrations, and Cloudflare Worker deployments to become more confident in troubleshooting. I will learn how to write better prompts, verify AI-generated SQL results, secure database credentials, and test tools before deploying them.
