# Release checklist (step 18, carried into steps 19 and 20)

> **Steps 19 and 20: production only.** The Free plan has room for only two more Hyperdrive
> configs and two more Neon branches, so step 20 has dev (`step-20-dev`) and
> production (`step-20`) and no staging Worker. The staging column below is step 18's
> design, kept for when the limits allow it again. CI runs the tests, then deploys
> production after a manual approval, then runs the eval gate against production.
> `npm run check:environments` now checks that step 20 shares no resource with step 19.

How a change reaches Stockroom's customers, and how it is taken back. The pipeline is
`.github/workflows/step-20-billing-and-distribution.yml`.

## Environments

| | dev | staging | production |
|---|---|---|---|
| Where | your laptop, `npm run dev` | `learn-mcp-step-20-staging` | `learn-mcp-step-20` |
| URL | http://localhost:8787/mcp | https://learn-mcp-step-20-staging.naveed-tech-lab-1.workers.dev/mcp | https://learn-mcp-step-20.naveed-tech-lab-1.workers.dev/mcp |
| Deployed by | nobody | CI, on every push to `main` | CI, after a manual approval |
| D1 (sign-in) | local | `learn-mcp-step-20-staging-auth` | `learn-mcp-step-20-auth` |
| Neon branch | `step-20-dev` | (none in step 20) | `step-20` |
| Hyperdrive | local connection string (`.env`) | `learn-mcp-step-20-staging`, `-enterprise-staging` | `learn-mcp-step-20`, `-enterprise` |
| KV, queues, Workflow | local | `…-staging-*` | `learn-mcp-step-20-*` |
| Secrets | `.dev.vars` | `wrangler secret put X --env staging` | `wrangler secret put X --env=""` |

Nothing is shared between environments: each has its own sign-ins, companies, settings,
orders, queues and secrets. A token from staging is refused by production, because its
audience is the staging `/mcp` (the smoke test checks this on every deploy).

**Custom domain.** Production would normally run on a custom domain (a `routes` entry with
`custom_domain: true` in `wrangler.jsonc`). This account has no domain of its own, so the
workers.dev URL is the production address. When a domain is added, the token audience
changes with the URL, so every client must reconnect, and `BETTER_AUTH_URL` changes
with it.

## Before the release

1. **Version.** Bump `version` in `package.json` (semver: patch = fix, minor = new tool or
   field, major = a tool or field removed or renamed) and the server version in
   `src/index.ts`.
2. **Changelog.** Add the version to `CHANGELOG.md`: added, changed, fixed, and any
   **breaking** change with its transition (keep the old field or tool for at least one
   release, and say when it goes).
3. **Migrations.** New Neon migrations only ADD (never edit an applied one). Apply them to
   `step-18-staging` first (`npm run neon:migrate:staging`), then to `step-18`
   (`npm run neon:migrate:prod`) BEFORE the production deploy, so the old version still
   works on the new schema.
4. **Push to `main`.** CI runs the architecture check, typecheck, retrieval set and every
   test, including the cross-tenant suite (`test/tenancy`), then deploys to staging and
   runs the live smoke test there (`npm run smoke:staging`).
5. **Eval gate.** CI runs step 17's tool-choice eval against staging. Below the floor in
   `evals/release-gate.json` the release stops. Never lower the floor to pass.
6. **Test plan.** For a change in tools or widgets, run the affected rows of
   `TEST-PLAN.md` on staging in Claude and ChatGPT.

## The release

7. **Approve.** GitHub > Actions > the run > **Review deployments** > production. CI deploys
   with the commit in the version message (`ci <sha>`).
8. **Gradual rollout (for a risky change).** Instead of the approval, upload without
   deploying and send part of the traffic to the new version:

   ```bash
   npx wrangler versions upload --env="" --message "v1.2.0"
   npx wrangler versions deploy <new-version-id>@10% <current-version-id>@90% --env="" -y
   # watch (below), then 50%, then 100%
   npx wrangler versions deploy <new-version-id>@100% --env="" -y
   ```

   Durable Object and Workflow class changes can't be split across versions: those go out
   at 100% at once.

## After the release: watch for an hour

In the Cloudflare dashboard > Workers > `learn-mcp-step-20`:

- **Metrics:** error rate, requests and CPU time against the hour before.
- **Logs** (`message = "tool_call"`): any `outcome = error`, grouped by `tool` and
  `error_type`; `duration_ms` per tool compared with the last release.
- **Traces:** a slow `tools/call <tool>` span, and which child (`db.transaction`,
  `db.connect`, `queue.send`, `workflow.*`) took the time.
- **Queues:** messages in the `-dlq` queues (they should stay at 0).
- **Audit log:** writes still record `ok`, and confirmations `confirmation_requested`
  then `ok`.

Roll back at once if errors rise, a tool starts failing, or a tenant check fails. Fix
afterwards, through the pipeline.

## Rollback

```bash
npx wrangler deployments list --env=""         # which version is live, and the one before it
npx wrangler rollback <previous-version-id> --env="" --message "rollback: <why>" -y
```

A rollback changes **code only**. It does not undo a Neon migration (which is why
migrations only add), D1 data, KV, secrets, or queue messages already sent. After a
rollback: confirm the live version with `wrangler deployments list`, check `/mcp` answers,
re-run the failing row of the test plan, then fix the bug and release again through the
pipeline. The practice rollback is in `NOTES.md`.
