# TENANCY.md: how Stockroom Inventory keeps companies apart

Decision record for the capstone (`learn-mcp-step-21`). Stockroom Inventory
serves many small distributors and retailers from one deployment, and no
company may ever see another's suppliers, costs, stock or orders.

## 1. Decision: pool (shared tables + row-level security), one tier

| | **Pool**: shared tables + RLS | **Bridge**: a schema per company | **Silo**: a database or Neon project per company |
| --- | --- | --- | --- |
| Isolation | Logical: every row carries `org_id`; forced policies hide other companies' rows | A naming boundary in one database | Physical |
| Cost | Lowest: one database, one Hyperdrive config | Low, catalog bloat | One database and Hyperdrive config (or a project) per company |
| Migrations | One run | One run per schema | One run per database (drift risk) |
| Fits | Hundreds of small companies on a low price | Rarely the best choice on Postgres | A few large or regulated customers who pay for it |

Stockroom Inventory's customers are small distributors and shops on a $0 to
$99 plan, so it uses **pool only**: the `neondb` database on the Neon project
`stockroom-inventory`, one Hyperdrive config per environment (query caching
off). The enterprise tier (a dedicated database behind the tenant router,
built in step 7) is **not** part of the capstone: no customer has asked for it
yet, and it doubles the Hyperdrive configs and migrations to run. The router
is still there (`src/tenant-databases.ts` lists one database), so adding the
tier later is a new database plus a row in `tenants`, not a rewrite.

Sources: [Neon: multitenancy](https://neon.com/docs/guides/multitenancy), book lesson
[19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/).

## 2. Where the tenant context comes from

`src/tenant.ts` resolves `{ orgId, userId, role, tier }` **once per request**,
in `src/index.ts`, before any tool runs:

1. The access token is verified (signature, issuer, audience = this `/mcp`,
   expiry). `orgId` is the company claim chosen at connect time; `userId` is
   `sub`. **Nothing from the model or the tool arguments is used.**
2. Membership and role are read from D1 on every request. A removed member
   gets 403 on the next call; a demoted manager loses manager tools on the
   next call, even with a pending confirmation.
3. The context is passed to the tools as `ctx`, together with `db(work)`: a
   function already bound to that company. Tools never get a connection
   string, a binding or a company id to choose.

A token speaks for **one** company for its whole life. There is no
switch-company tool: `list_my_companies` tells the user to disconnect and
reconnect, choosing the other company on the sign-in page.

## 3. Every place the server touches company data

| Place | How it gets the company | Guard |
| --- | --- | --- |
| Stock and catalog reads (`list_stock`, `get_product`, `list_suppliers`, `show_inventory_dashboard`, `open_reorder_form`) | `ctx.db` → `forTenant(connection, ctx.orgId)`, read-only | Fixed SQL with `org_id = $1`, plus forced RLS; `stock_levels` is a `security_invoker` view, so RLS applies through it |
| Purchase orders (`create_purchase_order`, `get_purchase_order`, `list_purchase_orders`, `approve_…`, `receive_…`, `cancel_…`) | same, read-write | RLS `WITH CHECK`; PO numbers unique per company under a per-company advisory lock; the supplier and every SKU are looked up in the caller's company, so another company's name is "not found" |
| Stock changes and reorder rules (`record_stock_change`, `set_reorder_rule`) | same | Insert-only ledger; column grants on the two rule columns; manager check for rules |
| Settings (`get_company_settings`, `update_company_settings`) | KV key `tenantKey(ctx, "settings")` → `org:<orgId>:settings`; Neon `company_settings` | RLS; manager check and a typed confirmation for update; the cache is deleted after an update |
| Purchase-order drafts and the write limit (`add_to_po_draft`, `view_po_draft`, `clear_po_draft`, `submit_po_draft`) | The `UserState` Durable Object named `tenantObjectName(ctx)` → `org:<orgId>:user:<userId>`, from the verified token only | No tool takes a user, company or object name; the same person in two companies gets two objects; the supplier and SKUs are checked against the company's own catalog before they enter the draft; `draft_id` is unique per company |
| Plan and usage (`get_my_plan`, `upgrade_plan`, every tool's usage check) | `company_plans` under RLS; the `CompanyUsage` Durable Object named `org:<orgId>:company` | The webhook takes the company only from our own `checkout_sessions` row |
| Audit log (every call, `list_audit_log`) | `ctx.db` | Forced RLS, append-only grants, managers only for reading |
| Members (`list_company_members`, `invite_member`, `remove_member`) | Better Auth, always `organizationId = ctx.orgId` | Manager role checked per call from D1 |
| Widgets | Their data arrives in the tool result; their buttons call tools through the host | The same guard and tenant context as any call |
| Logs | `tenantLog(ctx, …)`: `org_id`, `user_id`, `request_id`, `tier` first; never rows or tool inputs | — |

## 4. A company's life

- **Create:** a new account gets its own company, with the user as manager
  (Better Auth admin). It starts on the Free plan with an empty stockroom;
  `npm run neon:seed-company -- <orgId> [distributor|retailer] --prod` loads a
  demo stockroom for a trial.
- **Invite:** a manager calls `invite_member` (staff or manager). The server
  sends no email: the tool returns a link the manager passes on, and the
  invitee accepts it signed in with the **same** email address.
- **Remove:** a manager calls `remove_member` (typed confirmation). The
  person's next request for this company is refused (403).
- **Close:** an operator task, not a tool: export the company's rows, delete
  them by `org_id`, delete its KV keys (`org:<orgId>:*`), then the
  organization in D1.

**Known limit:** no email address is verified (the server sends no email),
so accepting an invitation proves the person has the link and is signed in
with the invited address. In production, turn on Better Auth email
verification and send the link by email.

## 5. Cross-tenant test results

See `NOTES.md` › Tests for the latest run. The suites that prove isolation:

| Suite | What it proves |
| --- | --- |
| `test/tenancy/cross-tenant.test.ts` | A (the distributor) and B (the retailer) each see only their own stock, suppliers and orders; the same PO number in both is two different orders; B's reorder form, dashboard and widget callbacks never show or touch A's data; a guessed SKU or PO number from another company is "not found"; an `org_id` slipped into the arguments is ignored; RLS still holds when a query has no `WHERE`; the settings cache is per company; invite, accept, demote and remove take effect on the next call |
| `test/tenancy/user-state.test.ts` | One person in two companies has two drafts and two write limits; B's draft can't use A's supplier or SKUs; submitting B's draft writes only B's rows |
| `test/matrix.test.ts` | Every inventory query, run as A, returns none of B's markers, and planted bugs (a policy removed, a filter removed) are caught |
| `test/security.test.ts` | RLS is enabled and forced with `USING` and `WITH CHECK` on every table with an `org_id`; with no company set the connector sees nothing |
