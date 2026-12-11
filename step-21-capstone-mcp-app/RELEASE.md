# Release checklist: Stockroom Inventory

How a change reaches Stockroom Inventory's customers, and how it is taken
back. The pipeline is `.github/workflows/step-21-capstone-mcp-app.yml`.

The capstone runs on its **own Cloudflare account** (the one that holds no
earlier step) and its **own Neon project** (`stockroom-inventory`), so it has
room for a real staging environment again: dev, staging and production, each
with its own Neon branch, Hyperdrive config, D1 database, KV namespace and
secrets. `npm run check:environments` fails if staging and production share
any resource, or if either shares one with step 20.

## Environments

| | dev | staging | production |
|---|---|---|---|
| Where | your laptop, `npm run dev` | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| URL | http://localhost:8787/mcp | https://learn-mcp-step-21-staging.qureshinaveed21.workers.dev/mcp | https://learn-mcp-step-21.qureshinaveed21.workers.dev/mcp |
| Deployed by | nobody | `npm run deploy:staging`, or CI on a push to `main` | `npm run deploy:production`, or CI after a manual approval |
| D1 (sign-in) | local | `learn-mcp-step-21-staging-auth` | `learn-mcp-step-21-auth` |
| Neon branch | `dev` | `staging` | `main` |
| Hyperdrive (caching off) | local connection string (`.env`) | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| KV (settings cache) | local | its own namespace | its own namespace |
| Durable Objects | local | `UserState`, `CompanyUsage` in the staging Worker | the same classes in the production Worker |
| Stripe | test mode | test mode, its own webhook destination | test mode, its own webhook destination |
| Secrets | `.dev.vars` | `wrangler secret put X --env staging` | `wrangler secret put X --env=""` |

Nothing is shared between environments: each has its own sign-ins, companies,
settings, stock and secrets. A token from staging is refused by production,
because its audience is the staging `/mcp`.

**Custom domain.** A client deployment would run on its own domain (a
`routes` entry with `custom_domain: true`). This account has no domain, so the
workers.dev URL is the production address. When a domain is added, the token
audience changes with the URL: every client reconnects, and `BETTER_AUTH_URL`
changes with it.

## Before the release

1. **Version.** Bump `version` in `package.json` (semver: patch = fix, minor =
   new tool or field, major = a tool or field removed or renamed) and the
   server version in `src/index.ts`.
2. **Changelog.** Add the version to `CHANGELOG.md`: added, changed, fixed, and
   any **breaking** change with its transition.
3. **Migrations.** Neon migrations only ADD (never edit an applied one: 001 to
   006 are applied on all three branches). Apply them to `staging` first
   (`npm run db:migrate:staging`), then to `main` (`npm run db:migrate:remote`)
   BEFORE the production deploy, so the old version still works on the new
   schema.
4. **Tests.** `npm test` (every test, including the cross-tenant suite), `npm run
   check:architecture`, `npm run check:environments`, `npm run typecheck`. CI
   runs the same on every push.
5. **Staging.** Deploy staging, then run the affected rows of `TEST-PLAN.md`
   there in Claude and ChatGPT.
6. **Eval.** `npm run evals` against staging. Below the floor in
   `evals/release-gate.json` the release stops. Never lower the floor to pass.

## The release

7. **Approve** (CI) or `npm run deploy:production` (by hand). CI deploys with the
   commit in the version message (`ci <sha>`).
8. **Gradual rollout (for a risky change):**

   ```powershell
   npx wrangler versions upload --env="" --message "v1.1.0"
   npx wrangler versions deploy <new-version-id>@10% <current-version-id>@90% --env="" -y
   npx wrangler versions deploy <new-version-id>@100% --env="" -y
   ```

   Durable Object class changes can't be split across versions: those go out
   at 100% at once.

## After the release: watch for an hour

In the Cloudflare dashboard > Workers > `learn-mcp-step-21`:

- **Metrics:** error rate, requests and CPU time against the hour before.
- **Logs** (`event = "tool_call"`): any `outcome = error`, grouped by `tool` and
  `error_type`.
- **Traces:** a slow `tools/call <tool>` span, and which child took the time.
- **Audit log:** writes still record `ok`, confirmations
  `confirmation_requested` then `ok`.

Roll back at once if errors rise, a tool starts failing, or a tenant check
fails.

## Rollback

```powershell
npx wrangler deployments list --env=""
npx wrangler rollback <previous-version-id> --env="" --message "rollback: <why>" -y
```

A rollback changes **code only**. It does not undo a Neon migration (which is
why migrations only add), D1 data, KV or secrets.
