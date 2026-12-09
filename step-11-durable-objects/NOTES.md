# Step 11 notes: Per-user state with Durable Objects

**Live MCP URL:** https://learn-mcp-step-11.naveed-tech-lab.workers.dev/mcp

> Step 11 runs on a **second Cloudflare account** (subdomain `naveed-tech-lab.workers.dev`).
> The first account hit the Workers Free plan's limit of 10 Hyperdrive configs (steps 06 to 10
> use 9), so I followed option 2 of `docs/costs-and-cleanup.md` (a second free account) instead of
> deleting an earlier step's config. Steps 01 to 10 stay live on the first account
> (`*.qureshinaveedgiaic.workers.dev`). `wrangler.jsonc` here only has this account's resource ids.

## What I built

A `UserState` Durable Object (`src/user-state.ts`), **one per signed-in person in one company**,
defined and bound in the same Worker that serves `/mcp` (binding `USER_STATE`, migration `v1`
with `new_sqlite_classes`, so the free plan's SQLite backend). It holds two things:

| State | What it does |
| --- | --- |
| A draft order | `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft` build an order over several messages. Adding a product already in the draft adds the quantities. |
| A write rate limit | At most **20 write-tool calls per person per minute** (a sliding window of timestamps). Checked first in every write tool: `create_order`, the four draft writers, `add_policy_document`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`. |

- **Name from the token only.** `src/index.ts` gets the object with
  `env.USER_STATE.idFromName(tenantObjectName(ctx))`, which is `org:<orgId>:user:<userId>` from the
  verified context. No tool takes a user, company, object name or draft id as input, so the model
  can never reach another person's draft, and the same user in two companies gets two objects.
- **The /mcp handler stays stateless.** `createMcpHandler` still builds a fresh `McpServer` per
  request with nothing in module scope. The object holds application state behind the verified
  user, not an MCP session (the old `McpAgent` pattern was one Durable Object per MCP session).
- **Exact count.** One object takes its calls one at a time (input gates while it awaits its own
  storage), so two parallel calls can't both read "19". Workers KV could, and Cloudflare's
  rate-limiting binding counts approximately, per location.
- **Clear error the model can act on:** "Rate limit reached: you have made 20 changes in the last
  minute … Nothing was changed by this call. Try again in N second(s), after HH:MM:SS UTC; calling
  sooner will be refused the same way. Read-only tools (list, view, search) still work."
- **Names checked early.** `add_to_draft` checks the customer and products against the company's
  own catalog in a read-only transaction (`checkOrderParts`, shared with `create_order`), so a
  draft never holds a name the order would refuse.
- **Idempotent submit.** Migration `012_draft_orders.sql` adds `orders.draft_id` (unique per
  company). `submit_draft` writes the order with the draft's id, and only then clears the draft
  (only that draft, never a newer one). If the reply is lost after the order is saved, a retry
  finds the order by `draft_id` under the order-number lock and returns it
  (`already_submitted: true`) instead of creating a second one.
- **Alarm.** Every change to the draft moves the object's alarm to 24 hours later. The alarm
  clears a draft untouched for 24 hours (and old rate-limit stamps), or reschedules itself if the
  draft was touched since. Between requests the object leaves memory; its storage stays, and the
  alarm wakes it just for this.
- **Annotations:** `view_draft` read-only; `add_to_draft` not read-only, not destructive, not
  idempotent; `clear_draft` destructive and idempotent; `submit_draft` adds data and is
  idempotent (per draft).
- **Orders still live in Neon.** The object holds small per-user state only; orders are business
  records, under row-level security.

## Resources

| What | Name | ID / note |
| --- | --- | --- |
| Cloudflare account | second free account | subdomain `naveed-tech-lab.workers.dev` |
| Worker | `learn-mcp-step-11` | secret `BETTER_AUTH_SECRET` only |
| Durable Object | `UserState` (binding `USER_STATE`) | SQLite backend, migration tag `v1` |
| D1 (auth only) | `learn-mcp-step-11-auth` | `b2cf6310-a589-40f8-b663-4c268747a859` |
| KV | `learn-mcp-step-11-kv` | `0475ec3c1bb14a4bb7f6615581f49bc9` |
| Hyperdrive (shared, `neondb`) | `learn-mcp-step-11` | `2ca35a1e7c7c4927ae0aeaf8ffd3ddd1`, caching off |
| Hyperdrive (dedicated, `stockroom_enterprise`) | `learn-mcp-step-11-enterprise` | `be6f137267d0452996cd7f26dfaf2b8f`, caching off |
| Neon branches | `step-11` (Worker), `step-11-dev` (local) | both from `step-10` with the `neon` CLI, no expiry; migrations 001-012 on all four databases |

The empty step-11 D1, KV and Hyperdrive first made on the old account were deleted before
switching accounts.

Deployed companies:

| Company | Tier | Policies | Signed in from |
| --- | --- | --- | --- |
| A: "Naveed Qureshi's company" | shared (`neondb`) | standard | Claude |
| B: "Muhammed Naveed's company" | dedicated (`stockroom_enterprise`, set before seeding) | strict | ChatGPT |

Both seeded with 125 demo orders, policies and 15 product descriptions embedded.

## Test results

- `npm test`: **162 / 162 passed** (14 files). New: `test/drafts.test.ts` (rate-limit and merge
  logic; **30 truly simultaneous `checkWrite` calls → exactly 20 allowed**; the draft survives
  between calls; the alarm clears a 25-hour-old draft and keeps a fresh one; the full draft flow
  through the tools into Neon; a re-sent draft after a lost reply gives the same order and one
  row; the 21st write is refused with when to try again, nothing changes, and read-only tools
  still work) and the cross-tenant `test/tenancy/user-state.test.ts` (the same user id in two
  companies never shares an object, draft or limit; crafted ids are refused; one person in A
  (shared) and B (dedicated) has two drafts, each checked against its own catalog, and B's order
  lands only in the dedicated database; no draft tool takes a user, company or object name).
  Each test uses its own object or user, so the rate-limit tests can't spend the draft tests' calls.
- `npm run typecheck`: clean. `npm run eval:retrieval:ci`: PASS at the baseline (found 6, abstained 2).
- Local end-to-end against `npm run dev` (port 8788, real `step-11-dev` branch, real local
  Durable Object): draft over two calls (5 bats, one line), unknown product refused with
  "The draft was not changed", submit → `SO-0126`, draft empty, then 25 parallel writes → exactly
  20 allowed in total, "Try again in 44 second(s)", `list_orders` still worked.

## Deployed tests (2026-12-08)

| Prompt | Claude (company A) | ChatGPT (company B) |
| --- | --- | --- |
| Start a draft order for Karachi Sports Mart with 2 Cricket Bat (English Willow) | draft started | draft started, "Draft — Not submitted", expires 9 December |
| Add 3 more of the same bat and 4 Football (Size 5) | 5 bats, 4 footballs | 5 bats, 4 footballs, 9 units |
| Show my draft order | 5 bats, 4 footballs, expiry 11:43 PM Dec 9 (Karachi time) | same, with the draft id |
| Submit my draft order | `SO-0126`, 34,350, draft empty | `SO-0126`, PKR 34,350, draft cleared |
| Show my draft again | no draft | no active draft |
| Rate-limit test | 25 calls: 1-20 passed, 21-25 refused, the exact message quoted ("Try again in 22 second(s)") | 11 + 11 calls in a new chat: 20 passed, the 21st (attempt 10 of the second batch) refused, then the 22nd |

Each company got its own `SO-0126` in its own database. Screenshots: `claude.png`, `chatgpt.png`
(draft flow) and `chatgpt-ratelimit.png` (rate limit).

**Where to see the object:** Cloudflare dashboard (second account) → **Durable Objects** →
`learn-mcp-step-11_UserState`. Locally, wrangler's explorer at `http://127.0.0.1:8788/cdn-cgi/explorer`.

## Findings

- **ChatGPT's Code Mode caps tool calls.** Asked for 25 calls at once, it stopped with "Code Mode
  exceeded the maximum number of tool calls" before reaching the server's limit. Two messages of 11
  calls each reached it. When I wrote "not in code mode" in the prompt, ChatGPT refused to call the
  tools at all.
- **ChatGPT read `cleared: false` as failure** ("0 succeeded"), though those calls worked; the draft
  was already empty. Only the 2 rate-limited calls were real refusals.
- **ChatGPT wraps a tool error** as `INVALID_ARGUMENT … RuntimeException: Error calling MCP tool`,
  with our message inside. Claude shows our message as it is.
- **Claude ran the 25 calls one after another**, as the README warns ("parallel" calls run in turn
  while the limit refills). They were fast enough that the 21st was still refused; the unit test
  proves the limit with truly simultaneous calls.
- **Cloudflare limits on the free plan:** 10 Hyperdrive configs per account. Step 11 moved to a
  second account. Local `wrangler dev` with the remote AI binding also needs the account's
  `workers.dev` subdomain to exist.
- **Port 8787 was still held** by step 10's local server, so step 11's `npm run dev` ran on 8788
  (`.dev.vars` points `BETTER_AUTH_URL` there).

## Practice

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 D, 7 A, 8 B, 9 C, 10 C

## Reflection

1. Because of Hyperdrive's 10-config limit, the enterprise config could not be created, so instead of deleting old resources I created a second Cloudflare account. I switched accounts, configured D1, KV and Hyperdrive again, and set the `naveed-tech-lab` subdomain.

2. In Step 11, port 8787 was busy because the Step 10 server was still running, so I used port 8788. The first test run failed because of the workers' warm-up, but in the second run 162/162 tests passed.

3. In `submit_draft` there was a risk of a duplicate order being created by a network failure, so I implemented idempotency through `draft_id` in migration 012. In the ChatGPT rate-limit testing I also got the expected error on the 21st call, and I understood the mistake of reading `cleared: false` as zero successful calls.
