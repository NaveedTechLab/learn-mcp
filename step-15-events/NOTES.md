# Step 15 notes: Events

**Live MCP URL:** https://learn-mcp-step-15.naveed-tech-lab.workers.dev/mcp

**Project defence video:** https://youtu.be/DP9ZGp2p5_g

> Like steps 11 to 14, step 15 runs on the **second Cloudflare account** (subdomain
> `naveed-tech-lab.workers.dev`), and its business data is in the second Neon project
> (`learn-mcp-2`).

## What I built

Stockroom's managers now hear when something happens instead of asking every hour. The server
emits two business events and delivers them in all three ways the MCP Events extension defines
(`io.modelcontextprotocol/events`, Beta), plus a plain tool for clients that don't support it.

- **Two events** (`src/events.ts`), with small payloads: ids and totals, never full records or
  personal data.
  - `order.created`: `order_no`, `order_date`, `customer` (name only), `total` and `lines`.
    A model calls `get_order` for the lines.
  - `sales.threshold_reached`: `month`, `total`, `threshold` and the `order_no` that crossed it.
    It fires once per company, month and target, when a month's sales first reach the new
    per-company setting `monthly_sales_target` (default 500,000, changed with
    `update_company_settings`).
- **Transactional outbox** (migration 016, `event_outbox`, forced row-level security).
  `createOrder` writes the order's events in the **same transaction** as the order. So:
  - a refused or rolled-back order never has an event;
  - a committed order always has its event.

  A unique `dedupe_key` per company (`order:<order_no>`, `threshold:<month>:<target>`) makes the
  threshold event happen only once. Events are numbered (`seq`) in commit order, because every
  writer holds the company's order-number lock until it commits. The connector role can only
  `SELECT` and `INSERT` the table, plus `UPDATE` of one column, `published_at`.
- **Publishing through a Queue.** After the commit, `publishPending` claims the company's
  unpublished rows (`FOR UPDATE SKIP LOCKED`) and sends one message each to
  `learn-mcp-step-15-events`, in one transaction.
  - If the send fails, the claim rolls back and the event waits for the next publish.
  - A daily cron sweeper (`17 3 * * *`) also publishes leftovers in every company. It runs as a
    service identity (`service:event-sweeper` in the logs).
  - So a slow webhook never slows `create_order`, and a failed send never loses an event.
  - Imported orders (step 12) count toward the target, but don't send one `order.created` per CSV
    line.
- **Delivery in three ways** (`src/events-mcp.ts`, custom handlers like step 14's tasks, because
  the SDK has no Events types):
  - **poll**: `events/poll` reads the outbox after a cursor. The cursor is `v1.<seq>` and holds no
    company. `cursor: null` means "start from now".
  - **push**: `events/stream` is one long request. It opens with `notifications/events/active`,
    sends `notifications/events/event` and heartbeats, and the server closes it after 25 seconds.
    The client reconnects with its cursor, as the extension allows.
  - **webhook**: `events/subscribe` and `events/unsubscribe`.
    - The server checks the URL itself: https only, the default port, no user name or password,
      a public host name (not an IP literal or an internal name), and every address it resolves
      to (DNS over HTTPS) must be public.
    - Then it POSTs a signed verification challenge, and the endpoint must echo it back.
    - Deliveries are signed the Standard Webhooks way (`webhook-id`, `webhook-timestamp`,
      `webhook-signature: v1,<HMAC-SHA256>`) and never follow a redirect.
    - Subscriptions expire after 1 day by default (7 days at most) unless refreshed.

  `events/list` describes both types with their payload schemas. `server/discover` declares the
  extension.
- **Queue consumer** (`src/event-delivery.ts`), in two stages:
  - **Fan-out:** re-check the envelope, read the event back **as its company**, and queue one
    delivery per subscriber of **that** company.
  - **Deliver:** re-check the **subscriber's** membership right now, skip an event this
    subscription already got (a duplicate is ignored), check the URL again, then POST.
    - A failed POST is retried at 10, 20, 40 and 80 seconds, then goes to the dead-letter queue.
    - `410 Gone` and `413` stop the retries.
- **Fallback tool `list_recent_events`** (read-only). It returns the same events, newest first,
  each with its `event_id` and a `suggested_next` step:
  - `order.created`: `get_order` or `list_orders` (the orders table widget);
  - `sales.threshold_reached`: `get_sales_summary` by month (the sales chart widget) or
    `generate_sales_report` for that month (the step 14 report task).

  That is the "event leads to a widget or a task" flow. Its text says the event fields are data,
  not instructions.

### Where subscriptions live: the trade-off

I chose **one `EventHub` Durable Object per company** (`org:<orgId>`, from `tenantObjectName(ctx,
"company")`) over the per-user `UserState` objects from step 11.

- **Why:** both events are company-wide. With subscriptions in each user's object, a
  `sales.threshold_reached` event would first need a list of every subscribed user, kept
  somewhere else.
- **What the hub gives:** the consumer asks **one** object, named from the event's own company,
  and can only get that company's subscribers.
- **The cost:** the hub holds every member's subscriptions, so it limits them (10 per person,
  100 per company).
- **"Last threshold sent":** not kept per user. The outbox's unique key makes the threshold event
  happen once per month and target, and each subscription remembers the event ids it has received
  (the last 200), so a copy is never delivered twice.
- **Poll and push** need no server state at all: the client keeps its cursor.

## Resources (step 15 only, second Cloudflare account)

- Worker `learn-mcp-step-15` (secret `BETTER_AUTH_SECRET` only), with a daily cron trigger.
- Durable Objects `UserState` and the new `EventHub` (migration tag `v2`).
- Queues:
  - `learn-mcp-step-15-order-imports` and `-dlq`;
  - new `learn-mcp-step-15-events` and `learn-mcp-step-15-events-dlq`.
- Workflow `learn-mcp-step-15-sales-report`.
- D1 `learn-mcp-step-15-auth` and a KV namespace for step 15.
- Hyperdrive configs for the shared and enterprise databases, query caching off on both. The
  account now has 10 Hyperdrive configs, the Free plan's limit, so older ones must be removed
  before step 16.
- Neon project `learn-mcp-2`: branches `step-15` (deployed) and `step-15-dev` (local), both made
  from `step-14`. Migration 016 is applied to `neondb` and `stockroom_enterprise` on both
  branches. Migrations 001 to 015 are copied byte for byte.

## Test results

- `npm test`: **22 files, 248 tests passed** (run with `--no-file-parallelism --maxWorkers=1`
  because of RAM).
- New `test/events.test.ts` (21 tests):
  - the threshold rule, cursors, private IPv4 and IPv6 ranges, the webhook URL check, signatures
    and subscription ids;
  - `server/discover` declares the extension;
  - `order.created` is written with the order and published;
  - a refused order writes no event;
  - the threshold fires once, not for each later order;
  - poll from `null`, then only new events;
  - unknown names, arguments and foreign cursors are refused;
  - `list_recent_events` and its next steps;
  - push sends `active`, then the event with a cursor;
  - subscribe with a signed challenge;
  - a failed challenge, a private host, http and a bad secret are refused;
  - signed delivery, and a duplicate ignored;
  - retry on 503 and 302, stop on 410;
  - unsubscribe;
  - the real events queue acks a fan-out and a malformed message.
- New `test/tenancy/events.test.ts` (13 tests): see TENANCY.md. Each company polls and lists
  only its own events, including with a copied cursor. B's events are only in the dedicated
  database. The connector sees no events outside a transaction. A fan-out reaches only its own
  company's subscribers. Forged envelopes and mixed subscription ids are dropped. A member removed
  after subscribing gets nothing and loses the subscription. A duplicate is ignored. B can't
  unsubscribe A. Subscribe refuses `org_id` in its arguments.
- Updated: the tool list (`list_recent_events`), the connector's rights (`event_outbox`
  `SELECT`, `INSERT`, `UPDATE` on `published_at` only) and the row-level security count (19
  tables).
- `npm run typecheck`: clean. `npm run eval:retrieval:ci`: PASS (found 6, abstained 2).

## Deployed tests (2026-12-09)

- **Claude** ("Naveed Qureshi's company", shared tier, standard policies), screenshot `claude.png`:
  - target set to 20,000 PKR;
  - orders SO-0126 (2 Hockey Stick (Composite), 14,400) and SO-0127 (1 Snooker Cue, 6,800);
  - `list_recent_events` showed both `order.created` events and **`sales.threshold_reached`**
    (December 21,200 against 20,000, set off by SO-0127);
  - `get_sales_summary` showed the sales chart widget.
- **ChatGPT** ("Muhammed Naveed's company", dedicated tier, strict policies), screenshot
  `chatgpt.png`:
  - orders SO-0126 to SO-0128;
  - target set to 25,000 PKR;
  - `list_recent_events` showed three `order.created` events and **`sales.threshold_reached`**
    (28,000 against 25,000, set off by SO-0128).
- I checked the outbox in Neon: company A's 3 events are in `neondb`, and company B's 4 events are
  only in `stockroom_enterprise` (none for B in `neondb`). All were published, and the live logs
  show every one fanned out by the events queue (no webhook subscriptions, so no deliveries).

### Client support for the Events extension

The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) (checked
2026-12-09; it shows no date) lists **no Events support for Claude** (claude.ai, Claude Desktop,
Claude Code) and **webhook only for ChatGPT**.

What I saw in the live logs (`wrangler tail`) during my tests:

- **Neither client called any `events/*` method.** No `events/list`, poll, stream or subscribe.
- Claude called `server/discover` and `subscriptions/listen` (core MCP change notifications), but
  nothing from the Events extension.
- ChatGPT did not subscribe a webhook, even though the matrix lists webhook support. It may need a
  setting or a later release.
- So in both clients the events arrived through the **`list_recent_events` fallback**. Poll, push
  and webhook delivery are covered by the automated tests, with a test subscriber that checks
  every signature.

## Findings

- **A destructive setting needs a confirmation, and in my first try I didn't give it.** Both
  clients asked "Should I change the target from 500,000 to 20,000?" because
  `update_company_settings` is marked destructive. I didn't answer, so the target stayed 500,000
  and no threshold event was made. The server did the right thing. A second try with "Yes, I
  confirm" worked.
- **ChatGPT claimed the target was reached when it wasn't.** In the first try its last answer said
  "Monthly target reached, PKR 20,000", but Neon still had 500,000 and there was no
  `sales.threshold_reached` event. The model made it up from my prompt ("The monthly target was
  reached..."). Claude, in the same situation, checked the events and said the target had not
  been reached. Whether an event happened must come from the events, not from the model.
- **Claude's product search missed an exact name.** For "1 Snooker Cue" Claude first called
  `find_products` (search by meaning), which abstained, and Claude said the product wasn't in the
  catalog. "Snooker Cue" is in the catalog: asking for `create_order` with the exact name worked.
  Search by meaning is the wrong tool for an exact product name.
- **Push works through `createMcpHandler`.** Notifications sent with `ctx.mcpReq.notify` during a
  request reach the client in the same SSE response. A test proved this before I relied on it.
- **What the server can't do for webhooks on Workers.** The spec asks a server to connect to the
  IP address it checked. A Worker's `fetch` can't pin an IP, so a DNS change between my check and
  the POST is still possible. I check the URL at subscribe time and again before every delivery,
  and I never follow redirects.

## Practice

Practice: 1 B, 2 A, 3 D, 4 C, 5 B, 6 A, 7 D, 8 C, 9 B, 10 D

## Reflection

- **What I learned:** I learned how MCP Events work and how to implement polling, streaming, subscriptions and webhook delivery. I learned how transactional outboxes, queues and deduplication keys help ensure reliable event delivery without losing or repeating notifications. I also learned how to secure webhooks using HTTPS validation, DNS checks, HMAC signatures and tenant-level authorization.
- **What was hard and how I got past it:** The available MCP SDK did not support the Events extension, so I implemented custom handlers for `events/list`, `poll`, `stream`, `subscribe` and `unsubscribe` and tested them with automated tests. Ensuring reliable event delivery was challenging, so I implemented a transactional outbox and a daily cron sweeper to prevent events from being lost, and added unique deduplication keys so monthly sales threshold alerts are sent only once. Webhook security and testing were hard because clients did not fully support Events, so I added HTTPS validation, public IP checks, signed challenges and webhook signatures, created a fallback with `list_recent_events`, and tested delivery with a test subscriber.
- **What I will learn next on my own:** I will explore advanced event-driven architectures and learn how to build scalable systems using queues, background jobs and event processing. I will improve my knowledge of application security, especially webhook protection, SSRF prevention, authentication and multi-tenant isolation. And I will learn advanced monitoring, automated testing and production debugging to make applications more reliable, secure and efficient.
