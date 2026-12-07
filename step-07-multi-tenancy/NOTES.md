# Step 07 notes: Multi-tenant MCP servers and databases

**Live MCP URL:** https://learn-mcp-step-07.qureshinaveedgiaic.workers.dev/mcp

## What I built

- `TENANCY.md`: pool / bridge / silo compared; decision: shared tables with
  row-level security for most companies, a dedicated Neon database
  (`stockroom_enterprise`) for an enterprise tier; full test results.
- `src/tenant.ts`: one tenant context `{ orgId, userId, role, tier }` per
  request, from the verified token (company), D1 (membership and role, every
  request) and the `tenants` table (tier). Helpers `tenantKey`,
  `tenantObjectName`, `TenantEnvelope` + `recheckEnvelope`, `tenantLog`.
- `src/db.ts` + `src/tenant-databases.ts`: the tenant router. Shared tier →
  `HYPERDRIVE` (neondb); dedicated → `HYPERDRIVE_ENTERPRISE`
  (stockroom_enterprise). Allow-listed bindings only; a bad `tenants` row fails
  closed. Tools only get `ctx.db(work)` and never know the tier.
- Migration 008: `tenants` and `company_settings`, both with forced RLS.
- Tools: `list_my_companies`, `get_company_settings`,
  `update_company_settings` (admin, cached in KV under `org:<orgId>:settings`,
  cache cleared on update), `invite_member`, `remove_member` (admin).
  Invitee accepts on `/accept-invitation`.
- Scripts: `neon:create-dedicated`, `neon:migrate` (runs on EVERY tenant
  database), `tenant:set-tier`, tier-aware `neon:seed-company`,
  `neon:local-env`, `hyperdrive:create`.
- `test/tenancy/`: cross-tenant suite (A shared, B dedicated) + helper unit tests.

## Resources

| What | Name |
| --- | --- |
| Worker | `learn-mcp-step-07` |
| D1 (auth only) | `learn-mcp-step-07-auth` |
| KV (settings cache) | `learn-mcp-step-07-kv` |
| Hyperdrive, shared | `learn-mcp-step-07` → `neondb` on branch `step-07`, caching off |
| Hyperdrive, dedicated | `learn-mcp-step-07-enterprise` → `stockroom_enterprise` on `step-07`, caching off |
| Neon branches | `step-07` (from `step-06`), `step-07-dev` (from `step-07`), never expire; each has `neondb` + `stockroom_enterprise` |

The Worker holds no connection string. Its only secret is `BETTER_AUTH_SECRET`.

## Test results

**Automated:** `npm test`: 8 files, **93 tests passed**. Planted bug (router
sends every company to the shared database): the tenancy suite **failed 2
tests**, then the bug was removed. Details in `TENANCY.md` section 7.

**Claude (company A "Naveed Qureshi's company", shared tier, admin):**
- Saw its own company, settings and 125 orders.
- Changed currency to USD and threshold to 100,000 (Claude asked first).
- `Show order SO-0126` (company B's order) → "There's no order SO-0126 in
  Naveed Qureshi's company". Screenshot: `claude.png`.
- Invited the second account, later removed it.

**ChatGPT (company B "Muhammed Naveed's company", dedicated tier, admin):**
- Saw its own company with PKR (A's USD change did not reach it).
  Screenshot: `chatgpt-company.png`.
- Recorded `SO-0126`.
- After accepting A's invitation and reconnecting for A's company (as a
  member): `Change our currency to EUR` → "Permission denied … Your account:
  Member"; `List my companies` showed both companies with the right roles.
  Screenshot: `chatgpt.png`.
- Picked each company in turn on the deployed server: the company picker
  appeared once per connect and did not loop.
- After A removed the account, the next call for A's company was refused.

**Which database each company reached:** `wrangler tail` logs every request
with `org_id` and `tier`: all of A's requests were `tier: "shared"`, all of
B's `tier: "dedicated"`. Checked in Neon as the owner:

| Database | A | B |
| --- | --- | --- |
| `neondb` (shared) | 125 orders, settings USD | 0 orders |
| `stockroom_enterprise` (dedicated) | 0 orders | 126 orders incl. `SO-0126` |

## Findings

- **Currency is only a label.** Claude warned that switching PKR → USD does
  not convert amounts and that a USD 100,000 threshold makes no order "large".
  A real client needs a decision: convert history, or apply the currency to
  new orders only.
- **No catalog tool.** ChatGPT asked for the product name instead of guessing,
  because no tool lists products. A `list_products` tool would help.
- **Invitations are not email-verified.** The server sends no email, so the
  link plus a matching signed-in email is the proof. Written down as a known
  limit in `TENANCY.md`.
- **Local D1 trap:** the local D1 migrations were first applied while
  `wrangler.jsonc` still had step 06's D1 id, so the new local D1 was empty
  (500 "Database schema mismatch"). Re-applying with the new id fixed it. A
  stopped `wrangler dev` also left a `workerd` holding port 8787.
- **Docker Desktop** would not start (WSL `MountDisk … E_ACCESSDENIED` on its
  disk on E:, even after the `icacls` fix). Tests ran against PostgreSQL 16
  inside Ubuntu WSL on the same `127.0.0.1:55432` with no code change.
- Pasted Neon strings again had `-pooler` and `sslmode=require`; fixed to the
  direct host with `sslmode=verify-full`.

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 D, 7 C, 8 A, 9 B, 10 C

## Reflection

- What I learned: I learned the importance of multi-tenant security, shared and dedicated databases, and testing for cross-company data leaks. Planting an intentional bug and seeing the tests fail gave me confidence that the security tests were working correctly.
- What was hard and how I got past it: The most difficult part was troubleshooting Docker, WSL, Neon connection strings, and local server issues. I learned to read logs carefully, check permissions, and find the root cause instead of making random changes.
- What I will learn next on my own: I also learned about tenant management, company switching, database migrations, and protecting customer data. In the future, I want to learn more about enterprise authentication, automated security testing, and scalable multi-tenant systems.
