# Architecture: the boundaries of Stockroom Inventory

The capstone, `learn-mcp-step-21`. Coding agents wrote most of this server,
and nobody reads every line of it. So the shape of the server is governed
instead (book lesson
[15.10 Architecture is the control](https://agentfactory.panaversity.org/building-ai-workers/code-review/architecture-is-the-control/)):
the boundaries below, each with a check in `scripts/check-architecture.sh`
that CI runs on every push and that **fails** a change crossing one.

**Where the rules came from.** They are step 17's rules, kept because the
capstone was built from step 20's code with the sales parts removed. Two
allow-lists got shorter (the queue and event wiring files are gone), which
made the rules stricter, not looser. The check passed on the new code with
no rule bent to fit it.

**How to change a rule.** An agent may *propose* a change to a rule. A rule
and the code it governs are **never changed in the same commit**: first the
rule (and its check) in a commit of its own, reviewed on its own, then the
code.

## The modules

```
                  src/index.ts  (wiring: the only place that holds env + bindings)
                     |   resolves the tenant ONCE per request (src/tenant.ts)
                     |   builds db(), the UserState and CompanyUsage stubs,
                     |   the settings cache, the Stripe webhook
                     v
   src/guard.ts   -> every tool: scope, confirmation, untrusted-output note,
                     audit, span, plan and usage (CompanyUsage)
                     |
   src/tools.ts          -> the inventory tools and screens
   src/company-tools.ts  -> companies, members, settings, audit log
   src/billing-mcp.ts    -> get_my_plan, upgrade_plan (the billing extra)
                     |   they get ctx + db(work) + the draft stub, never env or pg
                     v
   src/inventory.ts  -> all inventory SQL (every query also filters org_id)
   src/dashboard.ts  -> the dashboard's fixed panel list and their queries
   src/db.ts         -> forTenant(): BEGIN, set_config('app.tenant_id'), COMMIT
                        the ONLY importer of "pg"
   src/tenant.ts     -> tenantKey(), tenantObjectName(), tenantLog()
   src/settings.ts   -> the only reader and writer of KV (keys from tenantKey)
   src/user-state.ts -> the UserState Durable Object (draft + write limit)
   src/usage-meter.ts-> the CompanyUsage Durable Object (monthly units)
   widgets/          -> React pages in the user's browser; data comes in tool results
```

## The rules

| Rule | Boundary | Only these files may | Checked by |
| --- | --- | --- | --- |
| **A1** | The database driver | `src/db.ts` imports `"pg"` at run time. `import type` is allowed anywhere (it is gone after bundling). | search |
| **A2** | Transactions and the tenant setting | `src/db.ts` writes `BEGIN`, calls `set_config(` or makes a `new pg.Client`/`Pool`. | search |
| **A3** | Widgets stay in the browser | nothing in `widgets/` imports from `src/` or `"pg"`. | search |
| **A4** | Durable Object names | `idFromName(` is called only with `tenantObjectName(` on the same line, and only in `src/index.ts`. | search |
| **A5** | KV keys | only `src/settings.ts` calls `kv.get/put/delete/list`, and it builds keys with `tenantKey(`; only `src/index.ts` touches `env.KV`. | search |
| **A6** | Secrets and bindings (`env`) | only `src/index.ts` and `src/auth.ts` import `env` from `cloudflare:workers`; only `src/telemetry.ts` imports that module as a whole namespace (for `tracing`). | search |
| **A7** | Tests stay out of production | nothing in `src/` or `widgets/` imports from `test/`. | search |
| **A8** | The company comes from the token | no tool input schema has a field named `orgId`, `org_id`, `userId`, `user_id`, `company_id` or `tenant_id`. | search |

Rules a search can't check are proved by tests instead:

| Boundary | Proved by |
| --- | --- |
| Row-level security keeps companies apart, even when a query forgets its `WHERE` | `test/tenancy/cross-tenant.test.ts`, `test/matrix.test.ts` (planted bugs) |
| One person in two companies has two drafts and two write limits | `test/tenancy/user-state.test.ts` |
| Every tool goes through the guard (scope, confirmation, audit, usage) | `test/hardening.test.ts`, `test/observability.test.ts`, `test/billing.test.ts` |
| Staff can't approve, change rules or settings | `test/inventory.test.ts`, `test/tenancy/cross-tenant.test.ts` |
| Stock is a ledger: received once, never below zero | `test/inventory.test.ts` |
| No secret, token or personal data reaches a log line | `test/hardening.test.ts`, `test/observability.test.ts` |

## Why the data looks the way it does

- **Stock on hand is never stored.** It is the sum of `stock_movements`
  (opening, receipt, sale, adjustment), read through the view `stock_levels`,
  which runs `security_invoker` so row-level security still applies. A
  number that is stored twice can disagree with itself; a ledger can't, and
  it is the history the client asks for ("what happened to SHO-RUN-44?").
- **The connector can't rewrite history.** It may only `INSERT` movements,
  purchase orders and lines. It may `UPDATE` only the status columns of a
  purchase order and the two reorder-rule columns of a product (column
  grants, `test/security.test.ts`).
- **A delivery is received once.** A unique index on receipt movements per
  order and product means two "received" clicks at the same moment add the
  stock once.
- **PO numbers are per company** (`PO-1001`, `PO-1002`, ...), taken under a
  per-company advisory lock, so two orders created at once never share a
  number, and one company's numbering says nothing about another's.

## Running the check

```powershell
npm run check:architecture
```

It prints one line per crossing, `RULE <id>: <file>:<line>: <what>`, and
exits 1. It exits 2, failing on purpose, if `src/` or `widgets/` is missing
or a search itself fails. Its top comment lists what it **cannot** catch.
