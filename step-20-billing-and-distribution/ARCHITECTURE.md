# Architecture: the boundaries of the Stockroom sales server

Step 17 of `learn-mcp-step-20`. From this step on, coding agents write most of
the changes to this server, and nobody reads every line. So the learner
governs the **shape** of the server instead (book lesson
[15.10 Architecture is the control](https://agentfactory.panaversity.org/building-ai-workers/code-review/architecture-is-the-control/)):
the few boundaries below, each with a check in `scripts/check-architecture.sh`
that CI runs on every push and that **fails** a change crossing one.

**Who decided.** The rules were proposed from what the code does today. The
learner chose to follow the rules the step 17 README proposes (only the
tenant module opens a transaction and sets the tenant; tools and widgets
never import the database driver; KV keys and Durable Object names come only
from the tenant helpers; no tool input has an `orgId` or `userId`), plus the
env and folder rules that match the code as it is. The check passed on the
unchanged code, so no rule had to be bent to fit it.

**How to change a rule.** An agent may *propose* a change to a rule. A rule
and the code it governs are **never changed in the same commit**: first the
rule (and its check) in a commit of its own, reviewed on its own, then the
code. Otherwise a rule could quietly be bent to let one crossing through.

## The modules

```
                 src/index.ts  (wiring: the only place that holds env + bindings)
                    |   resolves the tenant ONCE per request (src/tenant.ts)
                    |   builds db(), the UserState stub, the queues, the Workflow
                    v
   src/guard.ts  -> every tool: scope, confirmation, audit, span (step 16, 17)
                    |
   src/tools.ts  -> the tools; they get ctx + db(work) + deps, never env or pg
     | sales.ts orders.ts imports.ts reports.ts events.ts playbook.ts ...
     v
   src/db.ts     -> forTenant(): BEGIN, set_config('app.tenant_id'), COMMIT
                    the ONLY importer of "pg" and the tenant router
   src/tenant.ts -> tenantKey(), tenantObjectName(), envelopeFor(), tenantLog()
   src/settings.ts -> the only reader and writer of KV (keys from tenantKey)
   widgets/      -> React pages in the user's browser; data comes in tool results
```

## The rules

| Rule | Boundary | Only these files may | Checked by |
| --- | --- | --- | --- |
| **A1** | The database driver | `src/db.ts` imports `"pg"` at run time. `import type` is allowed anywhere (it is gone after bundling). | search |
| **A2** | Transactions and the tenant setting | `src/db.ts` writes `BEGIN`, calls `set_config(` or makes a `new pg.Client`/`Pool`. | search |
| **A3** | Widgets stay in the browser | nothing in `widgets/` imports from `src/` or `"pg"`. | search |
| **A4** | Durable Object names | `idFromName(` is called only with `tenantObjectName(` on the same line, and only in `src/index.ts` and `src/event-deps.ts`. | search |
| **A5** | KV keys | only `src/settings.ts` calls `kv.get/put/delete/list`, and it builds keys with `tenantKey(`; only `src/index.ts` touches `env.KV`. | search |
| **A6** | Secrets and bindings (`env`) | only `src/index.ts`, `src/auth.ts`, `src/import-deps.ts` and `src/event-deps.ts` import `env` from `cloudflare:workers`; only `src/telemetry.ts` imports that module as a whole namespace (for `tracing`). | search |
| **A7** | Tests stay out of production | nothing in `src/` or `widgets/` imports from `test/`. | search |
| **A8** | The company comes from the token | no tool input schema (`const <name>Input = z.object(...)` or an inline `inputSchema: z.object(...)`) has a field named `orgId`, `org_id`, `userId`, `user_id`, `company_id` or `tenant_id`. | search |

Rules a search can't check are proved by tests instead:

| Boundary | Proved by |
| --- | --- |
| Row-level security keeps companies apart, in both tiers | `test/tenancy/cross-tenant.test.ts` and the rest of `test/tenancy/` |
| Background work re-checks the person's current role before acting | `test/tenancy/imports.test.ts`, `reports.test.ts`, `tasks.test.ts`, `events.test.ts` |
| Every tool goes through the guard (scope, confirmation, audit) | `test/hardening.test.ts`, `test/observability.test.ts` |
| No secret, token or personal data reaches a log line | `test/hardening.test.ts`, `test/observability.test.ts` |

## Running the check

```powershell
npm run check:architecture
```

It prints one line per crossing, `RULE <id>: <file>:<line>: <what>`, and
exits 1. It exits 2, failing on purpose, if `src/` or `widgets/` is missing or
a search itself fails, so a renamed folder can't turn it into a silent pass.
Its top comment lists what it **cannot** catch (dynamic imports, SQL built at
run time, names built in another file, fields added with `.extend()`,
anything in `scripts/` and `test/`).

## The deliberate crossing (step 17)

To prove the check enforces A1, one line was added to the top of
`src/tools.ts`, not committed, and the check run; then the line was removed
and the check passed again. The output is in `NOTES.md`.

## Step 20

No rule changed. The new modules follow the existing ones:
`src/billing.ts` (pure logic and SQL, no env), `src/billing-mcp.ts` (tools,
no env), `src/usage-meter.ts` (the CompanyUsage Durable Object; its own
storage, not Workers KV), and the webhook in `src/index.ts` (the only place
that reads the Stripe secrets). The webhook's company lookup without a
tenant is `billingCompanyForRef` in `src/db.ts`, the only file that opens
connections (A1, A2). `CompanyUsage` is named with `tenantObjectName(ctx,
"company")` in `src/index.ts` (A4). `npm run check:architecture` passes.
