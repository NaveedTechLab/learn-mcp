# Step 20 notes: Billing and distribution

**Live MCP URL (production):** https://learn-mcp-step-20.naveed-tech-lab-1.workers.dev/mcp

> Step 20 runs on the **third Cloudflare account** (subdomain `naveed-tech-lab-1.workers.dev`),
> like steps 16 to 19. Its business data is in the second Neon project (`learn-mcp-2`).
> Step 20 is **production only**, like step 19: no staging copy. Nothing was deleted to make
> room. After step 20 the account's Hyperdrive configs are full (10 of 10).
> Stripe runs in **test mode only** (a sandbox account); no real money moved.

## What I built

- **Plans** (`db/migrations/018_billing.sql`, `src/billing.ts`): Free (100 units a month),
  Pro ($29, 1,500 units) and Team ($99, 10,000 units).
  - A call costs 1 unit. A sales report costs 15 units for each month it covers.
  - `get_my_plan` and `upgrade_plan` are free, so a user can always see their plan and
    fix it.
  - The reasons for these prices are in `DISTRIBUTION.md`.
- **Usage meter** (`src/usage-meter.ts`): a Durable Object `CompanyUsage` for each company
  (`org:<orgId>`), holding a counter for each calendar month (UTC).
  - The check and the count happen in one step, so 20 calls at once can never go over
    the limit.
  - When a call is over the limit, nothing runs. The audit log records
    `limit_reached`, and the user gets a clear message with the next step.
- **Cost confirmation** (`src/guard.ts`): a report that would use 10% or more of the month's
  units asks first, with the same sealed elicitation as step 16, for example "This uses
  180 of your 1500 monthly usage units...". No units are counted until the user says yes.
- **Checkout** (`upgrade_plan`, `src/billing-mcp.ts`): only an owner or admin can upgrade.
  - The tool creates a Stripe Checkout session in subscription mode and sends the user to
    Stripe's own page, **outside the chat**: URL-mode elicitation where the client
    supports it, otherwise a plain link. The chat never sees card details.
- **Webhook** (`POST /stripe/webhook`): it checks Stripe's signature (HMAC-SHA256,
  within 5 minutes) and finds the company **only from the Checkout session it started
  itself**, never from metadata sent in the event.
  - It records each Stripe event once, so a duplicate does nothing.
  - It ignores an event older than the last one applied.
  - It writes an audit row as `service:stripe-webhook` in the company's own database
    (shared or dedicated).
- **Background work** (queue imports and the report Workflow): each job re-checks the
  plan before it writes. If the plan was downgraded or went `past_due` after the work
  started, the job stops and records why.
- **`get_my_plan` widget** (`ui://stockroom/my-plan.html`) shows a usage meter, the plans
  and an "Upgrade on Stripe" button. The button opens only an `https://checkout.stripe.com`
  link.
- **Scripts:**
  - `scripts/stripe-setup.ts` creates the products and prices and refuses a live key.
  - `scripts/set-plan-limit.ts` changes a plan's monthly units.
  - `scripts/set-stripe-secret.ps1` takes a key at a hidden prompt and saves it in the
    Worker and `.env`.
- **Distribution:** `DISTRIBUTION.md` covers:
  - the directory listing checklist;
  - drafts of the privacy policy and terms;
  - the plan for a reviewer test account;
  - listing vs custom connector;
  - the `BILLING_UPSELL=off` switch for a store that does not allow outside payment links.
- Kept: tenant rules, step 16 confirmations, scopes and audit log, step 17 architecture
  check, logs, spans and evals, step 18 release docs, and the step 19 dashboard.

## Resources (step 20 only, third Cloudflare account)

- Worker `learn-mcp-step-20`. Secrets: `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY`
  (new values), plus `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (test mode, which I
  entered myself).
- D1 `learn-mcp-step-20-auth` (84d7cea0…), auth migration applied.
- KV (3953cef0…).
- Queues `learn-mcp-step-20-order-imports`, `-events`, and their `-dlq` queues.
- Workflow `learn-mcp-step-20-sales-report`; rate-limit namespaces 2001 and 2002.
- Durable Object classes: the drafts from step 11 and the new `CompanyUsage` (migration
  tag `v3`).
- Hyperdrive `learn-mcp-step-20` (5531b9be…) and `learn-mcp-step-20-enterprise` (da1597e3…),
  caching off.
- Neon `learn-mcp-2`: branches `step-20` (from `step-19`) and `step-20-dev`.
  - New migrations: `018_billing.sql` (plans, company plans, Checkout sessions, Stripe
    events, RLS forced, two narrow definer functions for the webhook) and
    `019_billing_no_truncate.sql`.
  - 001 to 017 are unchanged.
- Stripe sandbox: products and prices Pro (`stockroom_pro_monthly`) and Team
  (`stockroom_team_monthly`), written into `plans` on both branches.
  - Webhook destination `learn-mcp-step-20` with 3 events: `checkout.session.completed`,
    `customer.subscription.updated` and `customer.subscription.deleted`.
- Companies (ids from the remote D1, by name):
  - A "Naveed Qureshi's company": shared tier, standard policies (Claude).
  - B "Muhammed Naveed's company": dedicated tier (`stockroom_enterprise`), strict policies
    (ChatGPT), set dedicated before seeding. Both have 125 orders and are embedded.

## Test results

- Tests: 27 files, 323 tests (19 skipped).
  - The full run passed 303 and failed 3 files: two `beforeAll` hooks timed out at 10 s
    and one timing test in `events.test.ts` failed, all under load on this machine.
  - Those 3 files then ran on their own and passed (40 of 40). The full suite was not
    run again after that.
- New `test/billing.test.ts` (12 tests):
  - a bad signature and an old timestamp are refused;
  - **a Checkout session for company C cannot change company D, even with D's id in the
    event metadata**;
  - an unknown session changes nothing;
  - a duplicate event sent twice at once is applied once;
  - an older event is ignored;
  - a member cannot upgrade and sees no link;
  - no Stripe key means "Nothing was charged";
  - **20 calls at once with a limit of 5 give exactly 5 ok and 15 `limit_reached`, and
    another company is not affected**;
  - a year report asks for confirmation before counting;
  - an import stops after a downgrade.
- Security tests updated:
  - the new table rights;
  - the only two definer functions allowed;
  - RLS on 23 tables, with `billing_refs` as the one exception: it has no RLS, the
    connector has no rights on it at all, and only the two definer functions use it;
  - no TRUNCATE on any table (migration 019).
- The test database is Docker `learn-mcp-step-20-pg` on port 55438.
- Typecheck green (server and widgets). Architecture check: no crossings of the 8 rules.
- Retrieval eval (CI): at or above the baseline (found 6, abstained 2).
- `check:environments`: production shares none of its 17 resources with step 19.

## CI/CD

`.github/workflows/step-20-billing-and-distribution.yml`:
- `test` runs the same checks as above.
- `production` deploys after a manual approval.
- `eval-gate` runs after production. Without `ANTHROPIC_API_KEY` (no credit) it fails by
  design, as in steps 18 and 19.

## Deployed tests (2026-12-11, production)

For the demo, the Free plan was set to 5 units on branch `step-20`, then set back to
100 afterwards. Every call was checked in Neon's `audit_log`.

- **Claude, company A (shared, `neondb`):**
  - `get_my_plan` showed Free, 0 of 5.
  - 5 calls went through as `ok`: `list_orders`, `get_sales_summary` twice,
    `find_products` and `list_company_members`.
  - Two of my questions were answered from earlier results without a tool call, so they
    used no units.
  - The 6th call (`list_orders`) gave `limit_reached` with the upgrade link.
  - I paid on Stripe's test page with a test card. The webhook
    (`checkout.session.completed`) ran with outcome `applied` as `service:stripe-webhook`,
    and `get_my_plan` then showed **Pro, active**.
  - Two other Checkout sessions I opened but did not finish changed nothing.
- **ChatGPT, company B (dedicated, `stockroom_enterprise`):**
  - 5 calls went through as `ok`: `list_orders`, `answer_business_question`,
    `show_sales_dashboard`, `find_products` and `list_company_members`.
  - The next three gave `limit_reached`.
  - Then `upgrade_plan` ran `ok`, the webhook `applied`, and `get_my_plan` showed **Pro**.
  - All of B's rows are only in the dedicated database.

## Screenshots

- `claude.png`: company A in Claude, the limit reached and the plan after the upgrade.
- `chatgpt.png`: company B in ChatGPT, the limit reached and the plan after the upgrade.

## Findings

- **ChatGPT did not show the upgrade link inside the limit message.** The server made the
  link (three Checkout sessions were created, one for each `limit_reached`), but it was
  part of an error result, and ChatGPT only said the limit was reached. Asking it to call
  `upgrade_plan` worked, because that tool returns the link as a normal result. Claude
  showed the link straight from the limit message.
- **"Show my plan" in ChatGPT first showed ChatGPT's own plan** (ChatGPT Free), not the
  Stockroom plan: the words clash with the host's own account. Later in the same chat it
  called `get_my_plan`. A listing should say "my Stockroom plan" in its examples, or the
  tool could be named `get_stockroom_plan`.
- **A tool call is what costs, not a question.** The model sometimes answers from data it
  already has, so the number of questions is not the number of units. Users need to see
  the meter (`get_my_plan`), not count their messages.
- **The plan comes only from Stripe's signed webhook**, never from the tool or the chat,
  so a user cannot give themselves Pro by asking for it.
- **Limits:** this account now has 10 of 10 Hyperdrive configs, and the Neon project is
  close to its branch limit. Step 21 needs a cleanup first (`docs/costs-and-cleanup.md`).

## Practice

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 A, 7 C, 8 D, 9 D, 10 A

## Reflection

**What I learned:**

- I learned how to enforce usage limits securely on the server.
- I understood Stripe Checkout and secure payment processing.
- I learned how to handle duplicate webhooks using event IDs.
- I understood how Durable Objects prevent simultaneous requests from exceeding usage limits.
- I learned why expensive actions need user confirmation.
- I understood private connectors, Claude Code skills and safe MCP configuration.
- I learned that pricing plans should be based on actual operating costs.

**What was hard and how I got past it:**

- Cloudflare and Neon limits were almost full, so I continued without staging.
- Security tests failed because of missing RLS and incorrect database permissions. I fixed them through a new migration.
- Cost confirmation appeared on unnecessary tools, so I restricted it to expensive report tools.
- Some tests timed out due to system load, so I ran them separately.
- Webhook handling was challenging, so I used server-created Checkout sessions and duplicate-event protection.
- ChatGPT sometimes misunderstood upgrade requests, so I improved tool usage and checked the actual results.
- API keys were difficult to handle safely, so I created a hidden prompt script to avoid displaying them.

**What I will learn next on my own:**

- Learn advanced Stripe billing and subscription management.
- Explore database security, RLS and webhook idempotency.
- Learn more about Durable Objects and concurrency control.
- Practice automated evaluations across ChatGPT and Claude.
- Improve API key management and secure authentication.
- Learn how to monitor server costs and optimize usage limits.
- Explore production deployment, monitoring and debugging.

**Overall:** I learned how to make AI-powered business tools more secure, reliable and cost-effective.
