# Billing: plans and how they are charged (the self-serve billing extra)

How Stockroom Inventory is sold. Built on step 20's billing, with the sales
report pricing removed. Directory listing (step 20's other half) is **not**
part of the capstone: Stockroom sells to its own customers through a custom
connector link, so this file covers plans and billing only.

## 1. Plans and what they cost us

Usage is counted in **units** per company per calendar month (UTC): one tool
call is 1 unit; `get_my_plan` and `upgrade_plan` are free.

| Plan | Price | Units a month | Who it is for |
| --- | --- | --- | --- |
| Free | $0 | 100 | Trying it out: about 3 questions a day |
| Pro | $29 / month | 1,500 | One small shop or distributor, daily use (about 50 calls a day) |
| Team | $99 / month | 10,000 | A busy stockroom with several staff |

**Why these limits (book lesson 17.9: start from the cost of a call).** A call
costs one Worker request, one or two Hyperdrive transactions on Neon and one
or two Durable Object requests: roughly $0.0005 to $0.002 on paid Cloudflare
and Neon plans. A Team company at its limit costs under $20 a month to serve,
Pro under $3, so each price covers its cost with margin, and Free is small
enough to give away. No tool is heavy enough to need more than one unit
today; a heavy one added later would get its own cost in `costOf`
(`src/billing.ts`). The model's tokens are paid by the user's own Claude or
ChatGPT plan, not by us.

## 2. How billing works (and why it can't be tricked)

- **The plan check is on the server, on every call** (`src/guard.ts`). The
  company's plan is read from Neon; its units are counted in the
  `CompanyUsage` Durable Object for that company (`src/usage-meter.ts`),
  which handles one call at a time, so twenty calls at once can't pass the
  limit. Over the limit the tool does not run; the answer says so and gives a
  manager an upgrade link. Every refusal is in the audit log as
  `limit_reached`.
- **Payment happens on Stripe's page, outside the chat.** `upgrade_plan`
  (managers only) creates a Checkout session on the server for the signed-in
  company and records it in `checkout_sessions`, then returns a **URL-mode
  elicitation** that opens Stripe Checkout. Clients without URL elicitation
  get the plain link. No form, widget or chat message ever asks for card
  details.
- **The plan changes only when Stripe's webhook says so** (`POST
  /stripe/webhook`). The webhook verifies Stripe's signature on the raw body,
  finds the company through the stored session or subscription id with ONE
  narrow lookup (`billing_company_for_ref`, migration 005; never metadata or
  `client_reference_id`), records the event id (a repeat does nothing),
  ignores an event older than the change already applied, then sets the plan
  inside that company's transaction, with an audit row under the service
  identity `service:stripe-webhook`.
- **Test mode only.** The Worker refuses a key that is not `sk_test_` or
  `rk_test_`. The Stripe products are "Stockroom Inventory Pro" and "Stockroom
  Inventory Team" (lookup keys `inventory_pro_monthly`,
  `inventory_team_monthly`), separate from step 20's.

Billing attack tests: `test/billing.test.ts`.

## 3. Setting it up (once per environment)

1. Paste your Stripe **test** secret key into `.env` as `STRIPE_SECRET_KEY`
   (you type it; it is never printed).
2. `npm run stripe:setup` (dev), `npm run stripe:setup -- --staging`,
   `npm run stripe:setup -- --prod`: creates or finds the two prices and
   writes their ids into `plans` on that Neon branch.
3. In the Stripe dashboard (test mode) > Developers > Webhooks, add a
   destination for `https://<worker>/stripe/webhook` with the events
   `checkout.session.completed`, `customer.subscription.updated` and
   `customer.subscription.deleted`, and copy its signing secret.
4. Put both secrets on the Worker with `scripts/set-stripe-secret.ps1`
   (`STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`; add `-Env staging` for
   staging).
