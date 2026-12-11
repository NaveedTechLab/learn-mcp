# SECURITY.md: threat model of Stockroom Inventory

The capstone, `learn-mcp-step-21`. This is the answer to a distributor's
security questionnaire: what the server protects, who might attack it, how,
what we did about each risk, and the test that proves it. Every test named
here runs in CI (`.github/workflows/step-21-capstone-mcp-app.yml`) against a
real Postgres.

Sources: [MCP security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices),
[authorization security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations),
[multi round-trip requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr),
[OWASP LLM01](https://genai.owasp.org/llmrisk/llm01-prompt-injection/), book lessons 17.7, 17.8, 18.4, 18.6, 18.7, 20.5 and 20.7.

## 1. What we protect (assets)

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Each company's stockroom: suppliers (with emails and payment terms), products and costs, stock movements, purchase orders | Neon project `stockroom-inventory`, branch `main` (production), shared tables with forced row-level security | The business records; a leak to another company is the worst failure |
| Company settings: currency and the purchase-order approval threshold | Neon (+ KV cache `org:<orgId>:settings`) | The threshold decides which orders a manager must approve |
| Memberships and roles (manager = admin, staff = member) | D1 (`member`) | Decide who may approve, change rules and invite |
| Audit log | Neon `audit_log` | Answers "who did what"; the Worker can't erase it |
| Purchase-order drafts, write counters, used confirmations | Durable Object `UserState` (`org:<orgId>:user:<userId>`) | Per-person state |
| Monthly usage units | Durable Object `CompanyUsage` (`org:<orgId>:company`) | Decides when a company hits its plan's limit |
| Plans and Stripe references | Neon `company_plans`, `checkout_sessions`, `stripe_events`, `billing_refs` | Who pays for what |
| Access tokens | Issued by our Better Auth, held by the AI apps | Speak for one person in one company for an hour |
| Server secrets: `BETTER_AUTH_SECRET`, `CONFIRM_STATE_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, the Neon owner and connector passwords | Wrangler secrets, Hyperdrive, the git-ignored `.env` / `.dev.vars` | Whoever holds them can mint sessions, forge confirmations, fake a payment or bypass the Worker |

## 2. Who might attack it

1. **A stranger on the internet** with no account: calls `/mcp`, the auth API, the discovery documents and the Stripe webhook.
2. **A signed-in user of another company** (company B attacking A): a valid token, the wrong company.
3. **Staff in the same company** trying a manager's action (approve an order, change a reorder rule or the threshold), or a manager who was **demoted or removed** while a confirmation is pending.
4. **An outsider who writes text the model will read**: a supplier's note, a product name, a display name. They never call a tool; they try to make the model call one (prompt injection). The demo distributor's fourth supplier carries exactly such a note.
5. **Another service** holding a token issued for something else and replaying it here.
6. **A compromised or careless AI app**: retries, double-submits, replays a confirmation, changes arguments after the user said yes.
7. **Someone faking a payment**: a forged or replayed Stripe event, or one recorded for another company.
8. **A leak of our own**: a secret in git, logs, an error message or a tool result.

## 3. Entry points

| Entry point | Who can reach it | Guard |
| --- | --- | --- |
| `POST /mcp` (tools and `ui://` resources) | Anyone; only tokens pass | Token check (signature, issuer, audience, expiry), `stockroom:read` scope, membership and role from D1, per-person rate limit, the tool guard |
| `/api/auth/*` | Anyone | Better Auth, PKCE, per-IP rate limit on sign-in, sign-up and client registration |
| `/.well-known/*` | Anyone | Read-only metadata, no secrets |
| `POST /stripe/webhook` | Anyone; only Stripe-signed events pass | Signature and timestamp check, the company only from our own record of the Checkout session, each event once |
| Widgets (`ui://` pages) | Render inside the AI app | React text nodes only, no fetch, CSP with no domains; the data arrives in tool results; buttons call tools through the host, so the guard checks them like any call |

## 4. Top risks, ranked, with the fix and the test

| # | Risk | Fix | Test that proves it |
| --- | --- | --- | --- |
| R1 | **Cross-tenant access**: B reads or changes A's suppliers, stock or orders (guessed PO numbers or SKUs, a company id slipped into the arguments, a widget's callback) | The company comes only from the verified token; no tool takes a company or user id; forced RLS on every business table **and** `org_id = $1` in every query; PO numbers and SKUs are unique per company, so B's `PO-1003` is B's own; KV keys and Durable Object names start with `org:<orgId>` | `test/tenancy/cross-tenant.test.ts`, `test/tenancy/user-state.test.ts`, `test/matrix.test.ts` (planted bugs must fail), `test/security.test.ts` (forced RLS, connector grants) |
| R2 | **An order approved without a manager**, including by prompt injection | `approve_purchase_order` and `set_reorder_rule` refuse staff with a 403 before touching the database; the role is read from D1 on every request; the tool description says to approve only when the user asks; orders at or above the threshold always wait | `test/inventory.test.ts` › "staff can't approve", `test/hardening.test.ts` › "a supplier note planted with instructions" |
| R3 | **A destructive action without the user's real consent**, a replayed confirmation, or arguments changed after the "yes" | The tool guard (`src/guard.ts`): `cancel_purchase_order`, `clear_po_draft`, `update_company_settings` and `remove_member` return `input_required` with a form-mode elicitation saying what will happen and asking the user to type a word (CANCEL, CLEAR, CHANGE or the email). The `requestState` is sealed with `CONFIRM_STATE_KEY` (HMAC-SHA256, 5-minute expiry) and bound to the company, user and AI app. A two-call `confirmation_token` fallback for clients without elicitation. Single use | `test/hardening.test.ts` › "confirmations: the two-call fallback" and "confirmations: elicitation with a sealed requestState"; `test/inventory.test.ts` › "cancelling asks the user first" |
| R4 | **Prompt injection through outsider text** turning a read into a write | Injected text can't write: every write needs a scope, a role and, if destructive, the user's typed confirmation. Results with outsider text (supplier notes, product names, member names, PO notes) carry `DATA_NOTE`; the server `instructions` say tool text is data; outsider names are echoed only as short, JSON-quoted values (`quoteData`), even in error messages; hidden and control characters are refused in input | `test/hardening.test.ts` › "prompt injection through outsider-written text" |
| R5 | **Stock or money miscounted**: a delivery received twice, stock below zero, a double-submitted draft | Stock is a ledger the connector can only add to; a unique index on receipts; adjustments that would go below zero are refused; a draft's id is unique per company, so submitting it twice returns the same order | `test/inventory.test.ts` › "receiving adds each line to stock exactly once", "never lets stock go below zero"; `test/drafts.test.ts` › "a retry after a lost reply" |
| R6 | **A token for another audience or issuer** replayed here, forged or expired tokens | `requireMcpAuth` verifies signature (JWKS), issuer `<url>/api/auth`, audience `<url>/mcp`, expiry and `azp`; no `client_credentials` grant | `test/hardening.test.ts` › "tokens" |
| R7 | **Over-powerful tokens** | Scopes `stockroom:read` (any `/mcp` call) and `stockroom:write` (every non-read-only tool, 403 `insufficient_scope`); the manager right stays a **role in D1**, never a scope; the connector role has no `BYPASSRLS`, no DDL, no DELETE, and UPDATE only on the PO status columns and the two reorder-rule columns | `test/hardening.test.ts` › "scopes"; `test/security.test.ts` › "the connector role" |
| R8 | **A faked payment** upgrades a company, or changes another's plan | The webhook checks Stripe's signature and timestamp; the company comes only from our own `checkout_sessions` record (never from the event's metadata); each event id is recorded once; an older event can't undo a newer one; upgrades start only from a manager, and the chat never sees a card | `test/billing.test.ts` |
| R9 | **Malformed or oversized input** | Zod 4 schema for every input: lengths, ranges, enums, SKU and PO-number formats; fixed SQL only | `test/hardening.test.ts` › "input validation" (8 cases) |
| R10 | **Secrets or personal data leaking** into git, logs, errors or tool results | Secrets only as Wrangler secrets / Hyperdrive / git-ignored files; the user's token is not handed on past the auth check; logs carry ids, counts and error codes, never rows, arguments, emails or tokens; database errors become a fixed message | `test/hardening.test.ts` › "secrets stay out of logs and tool results"; `test/observability.test.ts` |
| R11 | **Abuse that runs up cost** | Per-IP limit on sign-in and registration (20/min); per-person limit on `/mcp` (240/min); an exact per-person write limit (20/min) in `UserState`; the plan's monthly units in `CompanyUsage` | `test/hardening.test.ts` › "rate limits"; `test/drafts.test.ts` › "the per-user write limit"; `test/billing.test.ts` › "usage limits" |
| R12 | **No record of who did what** | `audit_log`: company, user id, AI app, request id, tool, outcome, duration; never arguments or emails; append-only for the Worker; `list_audit_log` for managers | `test/hardening.test.ts` › "the audit log"; `test/security.test.ts` (grants) |

## 5. Secrets: where they live and how to rotate them

| Secret | Lives in | Rotate |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Wrangler secret per environment; `.dev.vars` locally | Put a new random value with `npx wrangler secret put BETTER_AUTH_SECRET` (add `--env staging` for staging). Every user signs in again |
| `CONFIRM_STATE_KEY` | Wrangler secret per environment; `.dev.vars` locally | Same, with `CONFIRM_STATE_KEY`. Pending confirmations (at most 5 minutes old) stop working |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` (test mode) | Wrangler secrets; `.env` for `stripe:setup` | Roll the key in the Stripe dashboard (test mode), then `scripts/set-stripe-secret.ps1`. A live key (`sk_live_`) is refused |
| `stockroom_app` password (per Neon branch) | Hyperdrive config; `.env` | New value in `.env`, `npm run neon:connector -- prod`, then `npx wrangler hyperdrive update <id> --origin-password ...` |
| `neondb_owner` password | `.env` only (migrations and scripts), never the Worker | Reset in the Neon console, paste the new connection string into `.env` |
| `ANTHROPIC_API_KEY` (evals only) | `.env` and a CI secret; never the Worker | Delete the key in the Claude Console and create a new one |

A secret that was ever committed or pasted somewhere public is **rotated at
once**: deleting it in a later commit does not remove it from history.

## 6. What this does not cover

- The model can still *say* wrong things; the server makes sure it can't *do*
  them without the user.
- Rate-limit counts from the Cloudflare binding are per location and
  approximate; the exact limits are the per-person write limit and the plan's
  units.
- A manager can still change their own company's data, approve their own
  staff's orders or cancel any order: that is their role. Two-person approval
  (the creator can't approve their own order) is a feature to add if a client
  asks for it.
- Partial deliveries are recorded with `record_stock_change`, not against the
  order; a client that needs them would get a `receive_lines` tool.
