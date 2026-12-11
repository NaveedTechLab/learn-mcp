# Distribution: plans, billing and directory listings (step 20)

How Stockroom's sales server is sold and found. Written in step 20 of
`learn-mcp-step-20`. Nothing here has been submitted yet: the step asks for
the materials, not the submission.

## 1. Plans and what they cost us

Usage is counted in **units** per company per calendar month (UTC):
one tool call is 1 unit, a sales report is 15 units per month it covers (a
year is 180), and `get_my_plan` and `upgrade_plan` are free.

| Plan | Price | Units a month | Who it is for |
| --- | --- | --- | --- |
| Free | $0 | 100 | Trying it out: about 3 questions a day |
| Pro | $29 / month | 1,500 | One small distributor, daily use, a few reports |
| Team | $99 / month | 10,000 | A busy sales team, many reports |

**Why these limits (book lesson 17.9: start from the cost of a call).** A
call costs us one Worker request, one or two Hyperdrive transactions on Neon,
one Durable Object request and sometimes a Workers AI embedding. On paid
Cloudflare and Neon plans that is roughly $0.0005 to $0.002 a call, and a
year-long report (13 Neon queries plus Workflow steps) about 15 times a
call, hence 15 units a month. So even a Team company at its limit costs
under $20 a month to serve, and Pro under $3: each price covers its cost
with margin, and Free is small enough to give away. The model's tokens are
paid by the user's own Claude or ChatGPT plan, not by us (a connector-native
app, `docs/agent-factory-stack.md`).

## 2. How billing works (and why it can't be tricked)

- **The plan check is on the server, on every call** (`src/guard.ts`). The
  company's plan is read from Neon; its units are counted in a Durable Object
  named `org:<orgId>` (`src/usage-meter.ts`), which handles one call at a
  time, so twenty calls at once can't pass the limit. Over the limit the tool
  does not run; the answer says so, and gives an owner or admin an upgrade
  link. Every refusal is in the audit log as `limit_reached`.
- **Payment happens on Stripe's page, outside the chat.** `upgrade_plan`
  (owners and admins only) creates a Checkout session on the server for the
  signed-in company and records it in `checkout_sessions`, then returns a
  **URL-mode elicitation** that opens Stripe Checkout. Clients without URL
  elicitation get the plain link. No form, widget or chat message ever asks
  for card details.
- **The plan changes only when Stripe's webhook says so** (`POST
  /stripe/webhook`). The webhook verifies Stripe's signature on the raw body,
  finds the company through the stored session or subscription id with ONE
  narrow lookup (`billing_company_for_ref`, migration 018; never metadata or
  `client_reference_id`), records the event id (a repeat does nothing),
  ignores an event older than the change already applied, then sets the
  plan inside that company's transaction. It writes an audit row under the
  service identity `service:stripe-webhook`.
- **A cost is confirmed before it is spent.** A report that uses at least 10%
  of the month's units asks first with a form-mode elicitation stating the
  share ("This uses 180 of your 1500 monthly usage units…"), with the
  two-call fallback for other clients (the step 16 sealed `requestState`).
- **Cancellation stops queued work.** Imports and report runs re-check the
  plan at run time: work started before the plan was cancelled or downgraded
  stops at its next check (`planStopReason`).
- **Test mode only.** The Worker refuses a key that is not `sk_test_`/`rk_test_`.

Billing attack tests: `test/billing.test.ts` (12 tests).

## 3. Public listing or custom connector?

| | Public directory listing | Custom connector |
| --- | --- | --- |
| Who finds it | Anyone browsing Claude's Connectors Directory or ChatGPT's plugin directory | Only people given the URL by their admin |
| Review | Anthropic's or OpenAI's review, then a badge | None |
| Fits | Stockroom's self-serve product for many small distributors | One client company's private server (Stockroom's enterprise tier) |

Stockroom lists the multi-company product publicly, and gives an enterprise
client with a dedicated database a custom connector URL behind its own sign-in.

## 4. The ChatGPT listing setting

OpenAI's plugin guidelines (Commerce and monetization, 5.1) don't let a
listed plugin show plans, promote upgrades or link to checkout. So the
Worker has one setting, `BILLING_UPSELL` in `wrangler.jsonc`:

- `"on"` (Claude, custom connectors): `upgrade_plan` exists and admins get
  upgrade links.
- `"off"` (a ChatGPT directory listing): `upgrade_plan` is not registered,
  `get_my_plan` shows no link, and the limit message says to ask an admin.
  **The limits still apply**; upgrades happen on Stockroom's own website.

A ChatGPT listing would be a second Worker (`learn-mcp-step-20-chatgpt`)
with `BILLING_UPSELL: "off"` and the same database; not deployed in this step.

## 5. Directory checklist

Checked against Claude's submission guide and review criteria, the
`build-mcp-app` skill's directory checklist and OpenAI's submission guide.

| Check | Status |
| --- | --- |
| Remote server over HTTPS, Streamable HTTP at `/mcp` | ✅ `https://learn-mcp-step-20.naveed-tech-lab-1.workers.dev/mcp` |
| OAuth sign-in with discovery (protected-resource and authorization-server metadata) | ✅ Better Auth, CIMD and DCR |
| Least-privilege scopes, per-tool check | ✅ `stockroom:read` / `stockroom:write` (step 16) |
| Every tool has a title, a clear description and correct annotations | ✅ |
| Destructive tools confirm first | ✅ elicitation + two-call fallback |
| No payment, card or password inside the chat or a widget | ✅ Stripe's page only |
| Widgets: self-contained, no remote resources, host theme | ✅ CSP with no domains |
| Tenant isolation proved by tests | ✅ `test/tenancy/` + billing tests |
| Errors are clear and recoverable | ✅ |
| Privacy policy and terms published at public URLs | ❌ drafts below; need hosting on Stockroom's site |
| Support contact and a company behind the listing | ❌ Stockroom is fictional |
| Test account for the reviewer, with sample data | 🟡 plan below; create before submitting |
| Screenshots (3 to 5, Claude and ChatGPT) | 🟡 `claude.png`, `chatgpt.png` in this folder; more needed |
| Logo / icon (square) and short and long descriptions | ❌ not made |
| Custom domain (not `workers.dev`) | ❌ the account has none (RELEASE.md) |
| Stripe in live mode | ❌ by design: test mode only in this bootcamp |

## 6. Privacy policy (draft)

> **Stockroom Sales Assistant: privacy policy (draft).** Stockroom stores
> the business data your company puts into it (customers, products, orders,
> sales policies) in a database in Neon's Singapore region, kept apart from
> every other company's data. We keep your name, email and company
> membership to sign you in. We record which tools were called, when, by
> which user and with what outcome (never the arguments or results) to
> keep the service secure. Payments are handled by Stripe; we never see
> your card number. The AI app you connect (Claude or ChatGPT) receives the
> answers our tools return, under that app's own privacy terms. We do not
> sell data or use it to train models. An admin can remove members, and you
> can ask us to delete your company's data. Contact: privacy@stockroom.example.

## 7. Terms of service (draft)

> **Stockroom Sales Assistant: terms (draft).** Plans renew monthly until
> cancelled; a cancellation takes effect at once, moves the company to the
> Free plan and stops background work started before it. Usage over the
> plan's monthly units is refused, never billed. The service answers from
> your company's data and may be wrong: check figures before you act on
> them. Don't use it to store data you have no right to process. We may
> suspend use that harms the service or other customers. Stockroom's
> liability is limited to what you paid in the last three months.

## 8. Test account plan for reviewers

1. Create `reviewer@stockroom.example` and a company "Reviewer Demo Co".
2. Seed it with the demo sales (`npm run neon:seed-company -- <orgId> --prod`)
   and embed its policies (`npm run embed -- <orgId> standard --prod`).
3. Put it on the Team plan (a Stripe test-mode subscription), so the
   reviewer can try every tool, and give a second member account to show
   that members can't upgrade or read the audit log.
4. Give the reviewer the sign-in details in the submission form only, never
   in a public file; rotate the password after the review.

## 9. Still missing before a real submission

- A real company, support email and website for the listing.
- The privacy policy and terms hosted at public URLs.
- A custom domain, Stripe in live mode, and a production Stripe webhook.
- A logo and 3 to 5 screenshots per directory.
- The reviewer's test account (section 8).
- For ChatGPT: the second Worker with `BILLING_UPSELL: "off"`.
