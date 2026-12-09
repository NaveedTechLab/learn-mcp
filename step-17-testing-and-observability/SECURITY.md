# SECURITY.md: threat model and hardening of the Stockroom sales server

Written in step 16, carried into step 17 of `learn-mcp-step-17`. This is the
answer to a retailer's security questionnaire: what the server protects, who
might attack it, how, what we did about each risk, and the test that proves
it. Every test named here runs in CI
(`.github/workflows/step-17-testing-and-observability.yml`) against a real
Postgres. Step 17's additions are in section 9.

Sources: [MCP security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices),
[authorization security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations),
[multi round-trip requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr),
[OWASP LLM01](https://genai.owasp.org/llmrisk/llm01-prompt-injection/), book lessons 17.7, 17.8, 18.4, 18.6, 18.7, 20.5 and 20.7.

## 1. What we protect (assets)

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Each company's sales data: orders, customers (names, emails, cities), products, prices | Neon: `neondb` (shared tier) or `stockroom_enterprise` (dedicated tier) | The business records; a leak to another company is the worst failure |
| Company settings, playbook, policy documents | Neon (+ KV cache `org:<orgId>:settings`) | Change what every user and the model is told |
| Memberships and roles | D1 (`member`) | Decide who may read and who may change |
| Audit log | Neon `audit_log` (step 16) | Answers "who did what"; must not be erasable by the Worker |
| Drafts, write counters, used confirmations | Durable Object `UserState` (`org:<orgId>:user:<userId>`) | Per-person state |
| Webhook subscriptions and secrets | Durable Object `EventHub` (`org:<orgId>`) | Push events out of the server |
| Access tokens | Issued by our Better Auth, held by the AI apps | Speak for one person in one company for an hour |
| Server secrets: `BETTER_AUTH_SECRET`, `CONFIRM_STATE_KEY`, the Neon owner and connector passwords | Wrangler secrets, Hyperdrive, the git-ignored `.env` / `.dev.vars` | Whoever holds them can mint sessions, forge confirmations or bypass the Worker |

## 2. Who might attack it (attackers)

1. **A stranger on the internet** with no account: calls `/mcp`, the auth API and the discovery documents.
2. **A signed-in user of another company** (company B attacking A): valid token, wrong company.
3. **A member of the same company** who is not an admin, or an admin who has been **demoted or removed** while their work is still running.
4. **An outsider who writes text the model will read**: a CSV row, a customer or product name, a sign-up display name, a webhook payload. They never call a tool; they try to make the model call one (prompt injection).
5. **Another service or app** holding a token issued for something else (billing, a different MCP server) and replaying it here.
6. **A compromised or careless AI app**: retries, replays a confirmation, changes arguments after the user said yes, or asks for far too much.
7. **A leak of our own**: a secret in git, logs, an error message or a tool result.

## 3. Entry points

| Entry point | Who can reach it | Guard |
| --- | --- | --- |
| `POST /mcp` (tools, resources, skills, tasks, events) | Anyone; only tokens pass | Token check (signature, issuer, audience, expiry), `stockroom:read` scope, membership and role from D1, per-person rate limit, the tool guard |
| `/api/auth/*` (sign-in, sign-up, authorize, token, register, consent) | Anyone | Better Auth, PKCE, per-IP rate limit on sign-in, sign-up and registration, same-origin for cookie endpoints |
| `/.well-known/*` | Anyone | Read-only metadata, no secrets |
| Queue consumers (imports, events), the report Workflow, tasks | Our own Worker only | The tenant envelope, re-checked against D1 before each consequential action |
| The daily cron sweeper | Cloudflare | Runs as `service:event-sweeper`, least scope (publishes already-written events only) |
| Widgets (`ui://` pages) | Render inside the AI app | React text nodes only (no `innerHTML`), no fetch, data arrives in tool results |
| Webhook delivery (outbound) | Our Worker to a customer URL | SSRF checks (https only, public addresses only, DNS checked), HMAC-signed payloads, no user token |

## 4. Top risks, ranked, with the fix and the test

Ranked by impact times likelihood for a multi-tenant connector that acts for people.

| # | Risk | Fix | Test that proves it |
| --- | --- | --- | --- |
| R1 | **Cross-tenant access**: company B reads or changes A's data (guessed IDs, injected company names, shared caches, another company's run or import id) | Company only from the verified token; no tool takes a company or user id; forced RLS on every business table (two guards: SQL `org_id = $1` **and** policies); the tenant router picks the database; KV keys, DO names and log fields start with `org:<orgId>`; per-company skills and caller-dependent lists are `cacheScope: "private"` | `test/tenancy/*.test.ts` (cross-tenant, events, imports, reports, skills, tasks, user-state), `test/matrix.test.ts` (planted bugs must fail), `test/security.test.ts` (forced RLS, connector role) |
| R2 | **Destructive action without the user's real consent**, including one triggered by prompt injection, a replayed confirmation, or arguments changed after the "yes" | The tool guard (`src/guard.ts`): seven destructive or irreversible tools (`clear_draft`, `update_company_settings`, `update_company_playbook`, `add_policy_document`, `remove_member`, `cancel_sales_report`, `bulk_import_orders`) return `input_required` with a form-mode elicitation saying exactly what will happen and asking the user to type a word (the email, document name or CHANGE/CLEAR/...). The `requestState` is sealed by the SDK's `createRequestStateCodec` (HMAC-SHA256, constant-time, 5-minute expiry) with `CONFIRM_STATE_KEY`. **Two-call fallback** for clients without elicitation: a sealed `confirmation_token` that must come back with what the user typed. Single use (nonce kept in `UserState`). | `test/hardening.test.ts` › "confirmations: the two-call fallback" (wrong word, works once, replay refused, changed args, other tool, tampered, expired, other company, other admin) and "confirmations: elicitation with a sealed requestState" (form content, decline, tampered state `-32602`, cross-company state `-32602`, missing state, changed args) |
| R3 | **Prompt injection through outsider text** (customer/product names, CSV rows, display names, event data) turning a read into a write | Injected text can't write: every write needs a scope, a role and, if destructive, the user's typed confirmation. Results with outsider text carry `DATA_NOTE`; server `instructions` say tool text is data; outsider names are echoed only as short, JSON-quoted values (`quoteData`); control, zero-width and bidi characters are refused in names and CSV cells; widgets render text, never HTML | `test/hardening.test.ts` › "prompt injection through outsider-written text" |
| R4 | **Token for another audience or issuer** replayed here (confused deputy), forged or expired tokens | `requireMcpAuth` verifies signature (JWKS), issuer `<url>/api/auth`, audience `<url>/mcp`, expiry and `azp`; no `client_credentials` grant (no token without a person) | `test/hardening.test.ts` › "tokens: issuer, audience and expiry are checked on every request" |
| R5 | **Over-powerful tokens and tools** | OAuth scopes `stockroom:read` (needed for any `/mcp` call) and `stockroom:write` (every non-read-only tool, via the SDK's `requireScopes`, 403 `insufficient_scope` so the client can step up). Admin rights stay a **role in D1**, read on every request, never a scope or a token claim. The connector role has no `BYPASSRLS`, no DDL, no DELETE except on policy passages | `test/hardening.test.ts` › "scopes: least privilege per tool"; `test/security.test.ts` › "the connector role"; `test/tenancy/cross-tenant.test.ts` › member 403s |
| R6 | **Stale authority in background work**: a removed or demoted user's import, report, task, event delivery or pending confirmation still acting | Every queue message, Workflow run, task and event carries `{orgId, userId, requestId}`; the handler re-checks membership and role in D1 right before each write, publish or delivery and stops with a recorded reason. A confirmed call re-reads the role when it arrives. The cron sweeper is a service identity with least scope | `test/imports.test.ts` (removed / demoted mid-import), `test/reports.test.ts` (approver demoted, starter removed), `test/tenancy/tasks.test.ts` (removed / demoted while waiting), `test/tenancy/events.test.ts` (removed after subscribing), `test/hardening.test.ts` › "re-checks authority when the confirmed call arrives" |
| R7 | **Malformed or oversized input** (10 million rows, SQL in an order number, path traversal) | Zod 4 schema for every input: lengths, ranges, enums, formats, one-line names; no tool takes SQL, a table or a company; fixed SQL only | `test/hardening.test.ts` › "input validation" (6 cases), plus each step's own validation tests |
| R8 | **Secrets or personal data leaking** into code, git, logs, errors or tool results | Secrets only as Wrangler secrets / Hyperdrive / git-ignored files; `.dev.vars.example` and `.env.example` hold placeholders; the user's token is **not handed on** past the auth check (`authInfo.token` is `"(withheld)"`, outbound calls use the server's own credentials); logs carry ids, counts and error codes, never rows, arguments, emails or tokens; database errors become a fixed message | `test/hardening.test.ts` › "secrets stay out of logs and tool results" |
| R9 | **Abuse that runs up cost** (password guessing, registration floods, a runaway client) | Cloudflare rate limiting binding: `AUTH_LIMITER` 20/min per IP on sign-in, sign-up and client registration; `MCP_LIMITER` 240/min per person on `/mcp`; step 11's exact per-person write limit (20/min) in `UserState` | `test/hardening.test.ts` › "rate limits"; `test/drafts.test.ts` (write limit) |
| R10 | **No record of who did what** | `audit_log` (migration 017): company, user id, AI app, request id, tool, outcome, duration. Never arguments, results, tokens or emails. Append-only for the Worker (SELECT, INSERT only), RLS forced. `list_audit_log` for admins | `test/hardening.test.ts` › "the audit log"; `test/security.test.ts` (grants) |
| R11 | **Webhook SSRF** (an admin subscribes `http://169.254.169.254/`) | https only, public IPs only, DNS resolved and checked, redirects not followed | `test/events.test.ts`. Known gap: a Worker's `fetch` can't pin the IP it checked, so DNS rebinding between check and send stays possible (recorded in step 15) |

## 5. Tokens: what is checked, and what is left to us

- **Checked by `requireMcpAuth` (Better Auth) on every request:** the JWT signature
  against our JWKS, `iss` = `<url>/api/auth`, `aud` = `<url>/mcp` (this server
  only), `exp`, the `azp` claim, and the `stockroom:read` scope.
- **Checked per tool by the MCP SDK's `requireScopes`:** `stockroom:write` for every
  tool that is not read-only. It reads only the token's `scope` claim and answers
  `403 insufficient_scope` with the scopes to ask for.
- **Left to us (and done in `src/tenant.ts` on every request):** is this user
  still a member of the token's company, and with which role? Scopes say what an
  *app* may do; the role says what this *person* may do in this company. A
  demotion takes effect on the next call, without waiting for the token to
  expire.
- **No passthrough.** The token is used once, to authenticate the request. It is
  not given to tools, queues, workflows, events or webhooks. If Stockroom ever
  calls another service, it uses the server's own credentials for that service
  (MCP's Workload Authorization Grant for agents is still a draft).

## 6. The sealed confirmation, exactly

`createRequestStateCodec` (MCP SDK v2) signs, expires and checks in constant
time. It binds only what we give it, so here is all of it:

| Part | Where | Effect |
| --- | --- | --- |
| `bind()` = `"tools/call" \0 orgId \0 userId \0 clientId` | The codec's bind tag (an HMAC of this string, not the string) | Another company, another user or another AI app gets `-32602` (elicitation) or "made for another person, company or app" (fallback) |
| `tool` | Signed payload | A confirmation for `update_company_settings` can't run `remove_member` |
| `args` = SHA-256 of the canonical JSON arguments | Signed payload | Changing any argument after the "yes" is refused |
| `nonce` | Signed payload + `UserState` | Works once |
| `exp` = now + 300 s | Codec envelope | Expired confirmations are refused |

The payload is signed, not encrypted: the client can read it, so it holds no
personal data (a tool name, a hash and a random id). The form asks only for a
word to type; it never asks for a password, token or payment detail.

## 7. Secrets: where they live and how to rotate them

| Secret | Lives in | Rotate |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Wrangler secret; `.dev.vars` locally | `printf '%s' "$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")" \| npx wrangler secret put BETTER_AUTH_SECRET`. Signs sessions and encrypts the JWT signing keys: every user signs in again and reconnects |
| `CONFIRM_STATE_KEY` | Wrangler secret; `.dev.vars` locally | Same command with `CONFIRM_STATE_KEY`. Pending confirmations (at most 5 minutes old) stop working; nothing else changes |
| `stockroom_app` password (per Neon branch) | Hyperdrive config; `.env` (`CONNECTOR_PASSWORD_PROD/DEV`) | New value in `.env`, `npm run neon:connector -- prod`, then `npx wrangler hyperdrive update <id> --origin-password ...` for both configs |
| `neondb_owner` password | `.env` only (migrations and scripts), never the Worker | Reset in the Neon console, paste the new connection string into `.env` |
| Webhook signing secrets | `EventHub` storage, shown once to the subscriber | Unsubscribe and subscribe again |
| `ANTHROPIC_API_KEY` (step 17, evals only) | `.env` only; never the Worker, never CI | Delete the key in the Claude Console and create a new one. It costs money if it leaks, so it never goes in `.dev.vars`, git or chat |
| `EVAL_EMAIL` / `EVAL_PASSWORD` (step 17) | `.env` only | Change the account's password on the server; the eval signs in fresh each run |

A secret that was ever committed or pasted somewhere public is **rotated at
once**: deleting it in a later commit does not remove it from history.

## 8. What this does not cover

- DNS rebinding for webhooks (R11), as above.
- The model can still *say* wrong things (ChatGPT claimed a target was reached in
  step 15); the server makes sure it can't *do* them without the user.
- Rate-limit counts from the Cloudflare binding are per location and approximate;
  the exact limits are the per-person write limit and the confirmation step.
- A determined admin can still change their own company's data: that is their right.

## 9. Step 17: what testing and observability add

| Risk | Fix | Proof |
| --- | --- | --- |
| A coding agent crosses a boundary (a tool imports the driver, opens its own transaction, builds a KV key or takes an `orgId`) and the tests still pass | `ARCHITECTURE.md` rules A1 to A8, enforced by `scripts/check-architecture.sh` in CI; a rule and its code never change in one commit | The deliberate driver import in `NOTES.md` failed the check with `RULE A1` |
| A log line leaks data (arguments, emails, tokens) once the logs are kept and searchable in Workers Logs | One fixed `tool_call` line per call with ids, the tool, the outcome, the duration and a fixed `error_type` word; spans carry ids and names only | `test/observability.test.ts`, `test/hardening.test.ts` (secrets) |
| The eval writes to a real company | The MCP connector run enables only read-only tools (allowlist from tools/list annotations); write tools are evaluated choice-only, where nothing runs | `test/evals-set.test.ts` fails if a connector prompt names a write tool |
| The eval's token or key leaks | The token is fetched per run, kept in memory, never printed or written; the API key stays in `.env` | `scripts/evals.ts`, `scripts/eval-auth.ts` |
| Trace data costs or keeps too much | Sampling rates in `wrangler.jsonc`; traces and logs are kept 7 days | `OBSERVABILITY.md` |

The MCP connector is the Claude API calling this server with the eval user's
token (`authorization_token`). That is the token's purpose (this server is
its audience), and the server treats the call like any other client's:
sign-in, membership re-check, scopes, row-level security, audit.
