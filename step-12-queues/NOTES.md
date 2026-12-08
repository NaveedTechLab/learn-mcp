# Step 12 notes: Background work with Queues

**Live MCP URL:** https://learn-mcp-step-12.naveed-tech-lab.workers.dev/mcp

> Like step 11, step 12 runs on the **second Cloudflare account** (subdomain
> `naveed-tech-lab.workers.dev`). Steps 01 to 10 stay live on the first account.

## What I built

Stockroom's new customers arrive with old orders in a CSV. The import now runs in the
background through Cloudflare Queues, retries what fails, and reports bad rows, while the chat
keeps answering.

- **`bulk_import_orders` (the producer, admins only).** Checks the header
  (`customer,product,quantity,order_date`) and the size (at most 500 rows and 50,000
  characters, because the CSV passes through the model's context). It records one row in the new
  `imports` table, splits the rows into batches of 50 and sends them with one `sendBatch` call,
  then answers at once with an `import_id`. The insert and the send run in one transaction: if the
  queue refuses the batches, the import row is rolled back, so no import waits forever.
- **Every message carries the tenant envelope** (`orgId`, `userId`, `requestId`), built with
  `envelopeFor(ctx)` from the verified token. Nothing in the CSV can choose the company.
- **The consumer** (`queue()` in `src/index.ts`, logic in `src/imports.ts`) handles each message
  on its own, acked or retried one by one:
  1. **Authority at run time.** `recheckEnvelope` reads the starter's *current* role from D1
     before every batch. If they were removed, or demoted to member, the import becomes
     `refused` with the reason, and later batches write nothing.
  2. **The same tenant router as the tools.** `placementFor`, then `connectionFor`, then
     `forTenant`, so row-level security applies and the dedicated company's rows go only to its
     own database.
  3. **Idempotent.** A lock per import, a skip for rows that already have an outcome
     (`import_rows` primary key `(org_id, import_id, row_no)`), and `orders` unique on
     `(org_id, import_id, import_row)`. A batch delivered twice changes nothing.
  4. **A savepoint per row.** One bad row (unknown customer or product, bad quantity, impossible
     or future date) is recorded as failed with a short reason, and the good rows still go in.
- **Which errors retry.**
  - **Retried** with a growing delay (10, 20, 40… seconds, at most 120): the database or D1 can't
    be reached. Nothing of that message was kept, so a retry is safe.
  - **Not retried:** a bad row (recorded as failed), a malformed message (dropped), and a starter
    who lost the right (the import is refused). A retry wouldn't fix any of these.
  - **Retried only 3 times, then dropped:** an import that isn't found for that company and user.
    It may just not be committed yet.
- **Dead-letter queue with its own consumer.** After 3 retries a message moves to
  `learn-mcp-step-12-order-imports-dlq`. Its consumer re-checks the envelope, then marks that
  message's rows failed ("could not be processed after several tries"), so the import still
  finishes.
- **`get_import_status`** (read-only) shows only the caller's own imports in their company: rows
  done, failed and waiting, the first 10 failures by CSV line, and a count per reason. It keeps
  the reply small.
- **Migration `013_order_imports.sql`:** the `imports` and `import_rows` tables with row-level
  security forced. The connector role gets SELECT, INSERT and UPDATE on `imports`, and SELECT and
  INSERT on `import_rows`. No DELETE and no TRUNCATE. `orders` also gets `import_id` and
  `import_row`.
- **Queue settings** (`wrangler.jsonc`): batch size 5 messages, batch timeout 5 s, 3 retries,
  dead-letter queue, `max_concurrency` 2 (so a big import can't flood Neon). The step number is in
  both queue names, because a queue has one consumer and a later step must not take these
  messages.
- **Sample CSV:** `samples/orders-import.csv`, with 8 good rows and 5 deliberately bad ones.

### Queue or Workflow?

An import is many **independent** rows, so a Queue fits: batches run in any order, each one is
retried on its own, and a failure in one batch doesn't hold the others. A Workflow (step 13)
would fit a job with ordered steps and waits, such as "import, then wait for approval, then
email a report".

### Looking ahead: file uploads

Today the CSV travels as text inside the tool call, so it passes through the model's context;
that is why the 500-row and 50,000-character limit stays. Once clients support MCP's File Uploads
extension, `bulk_import_orders` would change like this:

1. It would hand the client a pre-signed upload URL to Cloudflare R2, under an
   `org:<orgId>:imports:<importId>.csv` key built with the tenant helper.
2. The client would upload the file straight to R2, so the bytes never pass through the model.
3. The tool would then queue only the import id.
4. The consumer would read and split the file from R2 itself.

The row limit could then grow a lot.

## Resources (step 12 only, second account)

| Resource | Name / id |
| --- | --- |
| Worker | `learn-mcp-step-12` (secret `BETTER_AUTH_SECRET` only) |
| D1 (auth) | `learn-mcp-step-12-auth` `1562a1da-76c8-4d04-9138-a1391a808c44` |
| KV | `learn-mcp-step-12-kv` `610a87b3b2b84270993f6c243493a3fd` |
| Queue | `learn-mcp-step-12-order-imports` (binding `ORDER_IMPORTS`) |
| Dead-letter queue | `learn-mcp-step-12-order-imports-dlq` |
| Hyperdrive (caching off) | `learn-mcp-step-12` `39aeb01889eb43e59bb6d7b902526bc5` (HYPERDRIVE), `learn-mcp-step-12-enterprise` `1df17a6aec8b4b9ba2ce3493f06dd4c7` (HYPERDRIVE_ENTERPRISE) |
| Neon branches | `step-12` and `step-12-dev`, both from `step-11`; migrations 001 to 013 on both databases of each |
| Durable Object | `UserState` (from step 11) |

## Test results

- `npm test`: **16 test files, 179 tests, all passing.**
  - New: `test/imports.test.ts` and the cross-tenant `test/tenancy/imports.test.ts`.
  - Updated: the tool list and annotations in `test/sales.test.ts`, and the grants and the
    17-table row-level security count in `test/security.test.ts`.
- `npm run typecheck`: clean.
- `npm run eval:retrieval:ci`: PASS (found 6, abstained 2, the baseline).

What the new tests prove:

- The CSV reader handles quotes, doubled quotes, CRLF and blank lines, and keeps spreadsheet line
  numbers. A wrong header, an empty file and more than 500 rows are refused.
- **Through the real queue** (Miniflare runs the consumer): 9 rows go in, then 6 are written and
  3 fail with reasons. A member who is not an admin is refused before anything is queued.
- **At-least-once delivery:** the same batch delivered again, and twice at the same moment,
  still makes 5 orders, not more.
- **Starter removed mid-import:** batch 1 writes 50 orders, then the person is removed, then batch
  2 writes nothing and the import is `refused` ("no longer a member").
- **Starter demoted mid-import:** the same test with a demotion ("no longer an admin").
- **Dead-letter queue:** the batch's rows are marked failed and the import is done.
- **Errors:** a malformed message is dropped, and "database down" is retried with no writes.
- **Cross-tenant attempts, all of which fail:**
  - B's envelope with A's import id.
  - A's company with B's user id.
  - B asking for A's import, or listing its own imports.

  Also: B's dedicated import lands only in the dedicated database.

## Local test (`npm run dev`, 2026-12-09)

`npm run dev -- --port 8788` ran the Worker locally on the `step-12-dev` branch, with Wrangler's
local queue (`learn-mcp-step-12-order-imports`, local) and a local D1.

1. A script client signed a new test user up through the server's own OAuth (register, PKCE,
   sign-up, consent, token), as an MCP client would.
2. Its company was seeded with `npm run neon:seed-company` (125 orders).
3. The client called `bulk_import_orders` with `samples/orders-import.csv`, then
   `get_import_status`.

**Result:** import `cc588a62-…` was queued at once (13 rows, 1 batch). The local consumer ran it
(`QUEUE learn-mcp-step-12-order-imports 1/1` in the Wrangler log). After about 6 seconds the
status was **done, 8 written, 5 failed**, with the same reasons for lines 10 to 14 as in the
deployed test. The log lines start with `org_id` (`import_queued`, then `import_batch` with
`outcome: written`).

This used a script client, **not** the MCP Inspector.

## Deployed tests (2026-12-09)

New D1, so new companies. **A** "Naveed Qureshi's company" is on the shared tier and connected in
Claude. **B** "Muhammed Naveed's company" is on the dedicated tier (set before seeding) and
connected in ChatGPT. Each has 125 demo orders and its policy set (A standard, B strict).

The same `samples/orders-import.csv` was imported in both apps:

- **Claude (A):** import `dcb1a9a3-…`, done, 8 written, 5 failed (lines 10 to 14 with the right
  reasons). Screenshot: `claude.png`.
- **ChatGPT (B):** import `9ac4d864-…`, done, 8 written, 5 failed. Screenshot: `chatgpt.png`.
- **Isolation:** ChatGPT (B) asked `get_import_status` for A's import id and got "No import … was
  found among your imports in this company."
- **Where the data lives** (checked in Neon as the owner): A's import and its 8 orders are only in
  `neondb` (shared), and B's only in `stockroom_enterprise` (dedicated).
- **Dashboard:** in Cloudflare (second account), **Storage & Databases → Queues** shows
  `learn-mcp-step-12-order-imports` with this Worker as producer and consumer. The DLQ stayed
  empty.

## Findings

- **Claude numbered the failed rows itself in its first answer** (rows 9 to 13, counting data
  rows). It did that before calling `get_import_status`. The tool's own numbers (lines 10 to 14,
  header = line 1) came only in the second answer. A model may "explain" results the server hasn't
  produced yet, so the status tool's text says plainly that lines count the header as line 1.
- **ChatGPT predicted the 5 bad rows** right after queuing, but said correctly that they would be
  reported by the import, not corrected.
- **Docker Desktop wouldn't start** after a Windows restart. WSL couldn't mount
  `E:\dokers\DockerDesktopWSL\main\ext4.vhdx` (`MountDisk/HCS/E_ACCESSDENIED`), and the test
  Postgres runs in Docker. It worked after fixing it with admin rights.
- **The UTC date was still 2026-12-08** while the local date was 2026-12-09, so
  `compatibility_date` is `2026-12-08` (Wrangler rejects a date ahead of UTC).
- **The Neon project is now at the Free plan's 10 branches** (production, step-05 to step-12, and
  step-12-dev). Step 13 will need one deleted in the Neon console first.

## Practice

Practice: 1 B, 2 D, 3 A, 4 C, 5 D, 6 B, 7 A, 8 C, 9 D, 10 A

## Reflection

- **What I learned:** I learned how to move slow work out of a tool call and into a queue. The tool now answers right away with an import ID, and the Worker writes the orders in the background. The big lesson was that a queue can deliver the same message twice, so I made each row safe to repeat with a unique `(import_id, row_no)` key, a database constraint and a lock per import. I also gave every row its own savepoint, so one bad row doesn't sink the whole batch.
- **What was hard and how I got past it:** Docker was the first wall I hit. After a Windows restart, WSL couldn't mount Docker's disk, so the test database wouldn't start at all. I fixed it with admin rights and the tests ran. Deciding what should retry was harder than I expected: a database failure should retry, but a bad row or a user who lost permission shouldn't, because trying again won't fix it. I added a consumer for the dead-letter queue so failed rows get marked and an import never sits "waiting" forever, and I kept the CSV limit at 500 rows and 50,000 characters.
- **What I will learn next on my own:** I want to learn Cloudflare Workflows for long, multi-step jobs, and file uploads so a CSV doesn't have to pass through the model's context. I also want to get more confident with Neon branches and migrations, tenant isolation and checking permissions at run time, testing failures and duplicate processing, and monitoring and logging in production.
