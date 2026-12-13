# Step 04 notes: Authorization with Better Auth and D1

**Live MCP URL:** https://learn-mcp-step-04.qureshinaveedgiaic.workers.dev/mcp

**Project defence video:** https://youtu.be/j--UyK9A7B0

## What I built

The step 03 notes server (Worker `learn-mcp-step-04`, its own KV namespace `learn-mcp-step-04-notes`), now behind OAuth sign-in, with companies (tenants) and roles.

| Piece | Where | What it does |
| --- | --- | --- |
| Auth database | D1 `learn-mcp-step-04-auth` (binding `AUTH_DB`) | Users, sessions, OAuth clients, consents, tokens, signing keys, companies and members. Auth data only. |
| Schema | `migrations/0001_better_auth.sql` | Written by Better Auth's CLI (`npm run auth:generate`, using `auth.cli.ts`), applied with `npm run db:migrate:local` / `db:migrate:remote`. |
| Better Auth config | `src/auth-options.ts`, `src/auth.ts` | `jwt()` signs access tokens; `organization({ creatorRole: "admin" })`; `mcp()` is the OAuth 2.1 server (no separate `oauthProvider()`); `cimd()` with the `mcp-2026-07-28` profile. Email + password sign-in. |
| Sign-in pages | `src/pages.ts` | `/login` (sign in or create an account), `/choose-company` (only for users in several companies), `/consent` (Allow / Deny, shows who is signed in and offers "Use another account"). |
| Token check | `src/index.ts` | `/mcp` sits behind `requireMcpAuth`: signature, issuer, audience (`<url>/mcp`) and expiry are checked; no token gives `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`. |
| Tenant context | `src/tenant.ts` | User = token `sub`, company = the token's `https://stockroom.example/org_id` claim (chosen at connect time), role = looked up in D1's `member` table **on every request**. Not a member any more → `403`. |
| Per-user notes | `src/tools.ts`, `src/resources.ts` | KV keys are `org:<orgId>:user:<userId>:note:<noteId>`, built only from the verified caller; `list_notes` and `resources/list` list only that prefix. |
| Admin-only tool | `list_company_members` | Lists the caller's own company with roles. For a member it returns `403 Forbidden: only company admins…` (checked in the handler on every call, not by hiding the tool). |
| CIMD fetcher | `src/cimd-fetch.ts` | https only, default port, no credentials, GET/HEAD only, 5 s timeout; refuses 301/302/303/307/308, passes 304 through. |

How a first sign-in works: the user creates an account on `/login`; a database hook creates a personal company ("<name>'s company") with the user as `admin`. When a user belongs to several companies, `/choose-company` asks which one this connection is for; that choice is stored with the consent and copied into every access token. No tool, resource or prompt takes a company or user ID as input.

## Which client registration Claude and ChatGPT used

Read from the live D1 `oauthClient` table after connecting:

- **ChatGPT:** Client ID Metadata Document, `client_id` = `https://chatgpt.com/oauth/client.json` (its document asks for `private_key_jwt` with keys at `https://chatgpt.com/oauth/jwks.json`).
- **Claude:** Client ID Metadata Document too, `client_id` = `https://claude.ai/oauth/mcp-oauth-client-metadata`.
- **Dynamic Client Registration** stays on only as the fallback the spec still allows; MCP Inspector and my test scripts used it.

## Security review (prompt 8)

- **Token validation:** `requireMcpAuth` checks the JWT signature against our own JWKS, the issuer (`<url>/api/auth`), the audience (must be this server's `/mcp`, so a token for another server is refused), expiry, and requires `azp`. A forged token gets `401` (tested).
- **Role and membership:** never taken from the token; read from D1 on each request, so demotion and removal take effect on the next call (tested).
- **Redirect URIs:** matched exactly; web clients must use https. MCP Inspector's `http://localhost:6274` / `http://127.0.0.1:6274` callback is allowed **only while the server itself runs on localhost** (`npm run dev`); the deployed server keeps the strict rule.
- **Secrets:** `BETTER_AUTH_SECRET` is in git-ignored `.dev.vars` locally and a Wrangler secret on the deployed Worker (different values, both random 32 bytes). Only `.dev.vars.example` with placeholders is committed. The Worker refuses to start auth with a missing or short secret.
- **CORS:** open (`*`) only for cookie-less endpoints (discovery, token, register, JWKS) and `/mcp` (which needs a bearer token). Cookie-based endpoints (sign-in, consent, choose company) are same-origin; Better Auth checks the Origin. The three pages send a strict CSP with `frame-ancestors 'none'` (no clickjacking) and write app-controlled text with `textContent`.
- **CIMD fetcher:** refuses redirects and lets 304 through, with a test for each case (`test/cimd-fetch.test.ts`). Better Auth's Node fetcher also pins DNS to a public IP; Workers can't, but a Worker's `fetch()` cannot reach private or loopback addresses, and the CIMD plugin rejects such `client_id` URLs before fetching.
- **Accepted risks for now:** Dynamic Client Registration is open (anyone can register a client; rate limits come later). Emails aren't verified (low impact: notes and companies are bound to the user ID, not the email). The `resources/list_changed` notice goes to every listener but carries no data (per-company events come in step 15).

## Test results

- `npm run typecheck`: passes.
- `npm test`: **31 tests pass** in the Workers runtime. The step 03 tests now run as a signed-in user. New tests (`test/auth.test.ts`) drive the real OAuth flow (register, `/login`, sign-up, `/choose-company`, consent, PKCE token exchange): no token → `401` with `resource_metadata`; a forged token → `401`; discovery documents (CIMD supported, DCR endpoint, S256); a user in another company can't list, read, delete or `resources/read` a note; a colleague in the **same** company can't see it either; the KV key is `org:<orgId>:user:<userId>:note:<id>`; an admin lists members; a member gets the 403 error; demoting the admin takes effect on the next call; removing a member gives `403` on the next call while their own company still works; no tool input mentions an org, user or company. `test/cimd-fetch.test.ts`: 301, 302, 303, 307 and 308 refused, 304 passed with `If-None-Match`, 200 unchanged, http / other port / credentials / POST refused.
- MCP Inspector (local): Inspector registered with DCR, our login page opened, I created an account and allowed access. `list_company_members` showed me as `admin`; `create_note` saved Multan Mills (`0tfbujgzb-656e8b67`), `list_notes` and `get_note` returned it. Then a second account (via "Use another account") saw **no notes**: Multan Mills was not visible.
- Deployed: `401` and discovery checked with curl; a full scripted OAuth flow worked against the live URL; the authorize endpoint resolved ChatGPT's metadata document and sent the user to `/login`. Steps 01 to 03 still answer 200.
- Claude (deployed, only `learn-mcp-step-04` on): added the connector, signed in on our page (account "Muhammed Naveed", a new personal company with me as admin) and allowed access. `create_note` saved Faisalabad Fabrics (`0tfbt8ip6-937e3895`); "list my notes" showed "Listed learn-mcp-step-04 customer notes" with only that note; `list_company_members` showed one member, me, as `admin`. Screenshots: `claude.png` (list my notes) and `claude-2.png` (list_company_members).
- ChatGPT (deployed, only `learn-mcp-step-04` selected): connected with a **different** account ("naveed tech lab"), so a different company. "list my notes" first returned **0 notes**: Claude's Faisalabad Fabrics note was not visible, which is the tenant isolation working. Then `create_note` saved Hyderabad Hardware (`0tfbsjsqy-7f84a61b`) and "list my notes" showed only that one note. Screenshot `chatgpt.png`.
- Live KV checked after both tests: Hyderabad Hardware is under ChatGPT's account's company prefix and Faisalabad Fabrics under Claude's account's company prefix (`org:<orgId>:user:<userId>:note:<id>`), so each user sees only their own notes.

## Findings

- The new MCP Inspector runs at `127.0.0.1:6274`, not `localhost:6274`, so its callback origin differs from older versions.
- Clearing OAuth state in the Inspector does not sign you out of the server: the browser still has the server's session cookie, so it skips the login page and goes straight to consent for the old account. I added "Signed in as … · Use another account" to the consent page, which signs out and continues the same connection.
- Better Auth refuses plain-http redirect URIs for web clients, including localhost (OAuth security BCP); that is why the Inspector callback needed a dev-only exception.
- When the authorize request doesn't look like a browser navigation, Better Auth answers `{ redirect: true, url }` as JSON instead of a 302; the pages and tests follow `url`.
- The live D1 also holds a "Test User" account and a "flow-script" client created by Claude's deployment check, with one note ("Flow Test") in its own company.
- Enterprise-Managed Authorization vs SSO: SSO (Better Auth's `@better-auth/sso`) lets a person sign in with their company's identity provider, but each employee still sees our consent screen. With Enterprise-Managed Authorization, the company's identity provider gives the AI app an ID-JAG for that employee, which our auth server would check (the IdP's published keys, issuer, audience = our server, expiry), map its subject (and email for existing accounts) to a user and company, then exchange for our own access token, so the admin decides once and nobody clicks consent. Optional prompt 9 (SSO) was skipped in this step, so nothing for SSO or ID-JAG was built, and I have not yet checked whether Better Auth 1.7.29 can accept an ID-JAG.

Practice: 1 B, 2 C, 3 D, 4 A, 5 B, 6 C, 7 A, 8 D, 9 C, 10 A

## Reflection

- **What I learned:** I learned how OAuth authentication, Better Auth, and D1 work together to secure an MCP server.
- **What was hard and how I got past it:** The challenging part was setting up authentication and testing tenant isolation between different companies. I verified it by connecting Claude and ChatGPT with separate accounts.
- **What I will learn next on my own:** Next, I want to learn more about SSO, Enterprise-Managed Authorization, and improving MCP server security.
