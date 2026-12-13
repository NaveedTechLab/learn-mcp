# Step 18 notes: Deploying and testing

**Live MCP URL (production):** https://learn-mcp-step-18.naveed-tech-lab-1.workers.dev/mcp

**Project defence video:** https://youtu.be/U7FC0205e0A

Staging: https://learn-mcp-step-18-staging.naveed-tech-lab-1.workers.dev/mcp

> Step 18 runs on the **third Cloudflare account** (subdomain `naveed-tech-lab-1.workers.dev`),
> like steps 16 and 17, because the second account (steps 11 to 15) is at the Free plan's limit
> of 10 Hyperdrive configs. Its business data is in the second Neon project (`learn-mcp-2`).

## What I built

Stockroom is going live with paying customers, so the server now has separate environments,
a pipeline that tests before it deploys, a release checklist with a rollback, and a
cross-client test plan.

- **Three environments** (`wrangler.jsonc`, `RELEASE.md`):
  - **dev**: `npm run dev` on my laptop, with Neon branch `step-18-dev`;
  - **staging**: Worker `learn-mcp-step-18-staging` (`env.staging`), with Neon branch
    `step-18-staging`;
  - **production**: Worker `learn-mcp-step-18` (the top level), with Neon branch `step-18`.

  Wrangler does not inherit bindings, so staging lists each one again with its **own** D1,
  KV, queues and DLQs, Workflow, Hyperdrive configs, rate-limit namespaces and secrets. Staging
  has no cron: the outbox sweep is a production job.
- **`scripts/check-environments.ts`** (`npm run check:environments`, in CI) reads
  `wrangler.jsonc` and fails if staging and production share any resource id or name, or if
  staging is missing a binding. Result: none of the 17 resources is shared.
- **Secrets per environment.** `BETTER_AUTH_SECRET` and `CONFIRM_STATE_KEY` are new random
  values for each Worker (`wrangler secret put … --env staging` and `--env=""`) and for
  `.dev.vars`. None is committed: `.dev.vars.example` and `.env.example` hold placeholders
  only.
- **Neon scripts** take a third target, `staging` (`scripts/owner-db.ts`):
  `neon:migrate:staging`, `hyperdrive:create:staging` and `neon:connector -- staging`. Each
  branch has its own `stockroom_app` password.
- **CI/CD** (`.github/workflows/step-18-deploy-and-test.yml`):
  - **every push**: architecture check, environment check, typecheck, retrieval set, and
    every test, including the cross-tenant suite;
  - **push to `main`**: deploy to staging, then the live smoke test (`scripts/smoke.ts`);
  - **eval gate**: step 17's tool-choice eval against staging (`npm run evals:gate`). The
    release stops below `evals/release-gate.json` (85% pass or overlap);
  - **production**: deploys only after a manual approval (GitHub environment `production`),
    with the commit in the version message.
- **Live smoke test** (`scripts/smoke.ts`) on the deployed Worker:
  - no token gives 401 with `resource_metadata`;
  - two staging accounts each see only their own company;
  - `list_orders` works on the shared and the dedicated tier;
  - a staging token is refused by production, because its audience is the staging `/mcp`.
- **Release checklist** (`RELEASE.md`): semver, `CHANGELOG.md`, additive-only migrations
  applied before the deploy, gradual rollout with `wrangler versions deploy …@10%`, what to
  watch for an hour in metrics, logs, traces, DLQs and audit_log, and the rollback steps.
- **Cross-client test plan** (`TEST-PLAN.md`): every tool and all 4 widgets, for claude.ai,
  Claude Desktop and ChatGPT, plus isolation and safety rows. A tick needs proof in
  audit_log or the logs.
- **Custom domain:** not used. This account has no domain, so the workers.dev URL is the
  production address. `RELEASE.md` says what changes when a domain is added: the token
  audience changes, so every client must reconnect.
- **Kept from earlier steps.** These are unchanged:
  - the tenant rules and the authority re-checks;
  - step 16's confirmations, scopes and audit log;
  - step 17's architecture check, structured logs, spans and evals.

## Resources (step 18 only, third Cloudflare account)

| | production | staging |
|---|---|---|
| Worker | `learn-mcp-step-18` | `learn-mcp-step-18-staging` |
| D1 (auth migrations applied) | `learn-mcp-step-18-auth` | `learn-mcp-step-18-staging-auth` |
| KV | `learn-mcp-step-18-kv` | `learn-mcp-step-18-staging-kv` |
| Queues | `learn-mcp-step-18-{order-imports,events}` + `-dlq` | `learn-mcp-step-18-staging-…` + `-dlq` |
| Workflow | `learn-mcp-step-18-sales-report` | `learn-mcp-step-18-staging-sales-report` |
| Hyperdrive (caching off) | `learn-mcp-step-18`, `-enterprise` | `learn-mcp-step-18-staging`, `-enterprise-staging` |
| Neon branch (`learn-mcp-2`) | `step-18` | `step-18-staging` |

- Local dev uses Neon branch `step-18-dev`.
- All three branches were made from `step-17`, through `step-18`.
- Neon's Free plan allows 10 branches per project. I deleted the old dev branches
  `step-14-dev` to `step-17-dev` myself in the Neon Console, as `docs/costs-and-cleanup.md`
  says. The live steps' own branches were kept.
- There is no new migration, so 001 to 017 are byte for byte the same as step 17.

## Test results

- `npm test`: **25 files, 300 tests passed** (run with `--no-file-parallelism --maxWorkers=1`
  because of RAM), against Docker `learn-mcp-step-18-pg` on port 55436.
- `npm run typecheck`: clean. `npm run check:architecture`: OK.
  `npm run check:environments`: OK.
- `npm run eval:retrieval:ci`: PASS (found 6, abstained 2).

## CI/CD status

- **GitHub environments:** `production`, with me as the required reviewer, and `staging`.
- **Secrets set:** `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `SMOKE_A_*`,
  `SMOKE_B_*`, `EVAL_EMAIL` and `EVAL_PASSWORD`.
  - The API token is `learn-mcp-step-18-ci`. It covers this one account only, with the Workers
    template plus D1, Queues and Hyperdrive Edit, has no zone policy, and expires on
    2027-03-11.
  - The smoke and eval accounts are two staging-only sign-ups: "Staging A's company" is
    shared, and "Staging B's company" is dedicated (set before seeding).
- **`ANTHROPIC_API_KEY` is not set:** I have no Claude API credits, and an OpenRouter key
  can't call the Claude API's MCP connector.
- **So a push to `main`:**
  - runs every check and test;
  - deploys staging and runs the live smoke test;
  - then the eval gate **fails and blocks production**, which is the release rule working
    as designed.
- Production (`learn-mcp-step-18`) was deployed by hand with `npm run deploy:production`.
  Adding `ANTHROPIC_API_KEY` later completes the pipeline with no code change.

## Deployed tests (2026-12-10, production)

- **Setup:** I took the company ids from production D1 by name. Company B was set to the
  dedicated tier **before** seeding. Then each company got 125 demo orders, company A the
  standard policies and company B the strict ones.
- **Claude** ("Naveed Qureshi's company", shared tier, admin). These calls are in audit_log
  in `neondb`, all `ok`:
  - list_my_companies;
  - list_orders (table widget);
  - get_sales_summary (chart widget);
  - search_sales_policy, find_products, add_to_draft;
  - start_sales_report and get_report_status;
  - list_audit_log.

  `clear_draft` gave `confirmation_requested`, then `ok`.
- **ChatGPT** ("Muhammed Naveed's company", dedicated tier, admin). These calls are in
  audit_log in `stockroom_enterprise` only:
  - list_my_companies;
  - list_orders;
  - get_sales_summary (chart widget);
  - search_sales_policy, get_company_settings.

  `update_company_settings` (threshold 600) gave `confirmation_requested`, then `ok`.
- **Isolation:** company B's calls are only in the dedicated database and company A's only
  in the shared one. "Switch to Muhammed Naveed's company" ran only `list_my_companies`, and
  no tool switched.
- **Practice rollback** (production):
  - deployed version `8ffc7ae7` ("v1.0.0 practice release");
  - ran `wrangler rollback 6ac79bce --message "practice rollback (step 18)"`;
  - `wrangler deployments list` then showed `6ac79bce` at 100%, and `/mcp` still answered
    401 without a token.

## Screenshots

`claude.png` and `chatgpt.png` are my own screenshots of the production server: the 2025
sales chart widget from `get_sales_summary`, in Claude (company A) and in ChatGPT (company B).

## Findings

- **First runs of the write tools failed, and only audit_log showed why.**
  - "Add Snooker Cue" ran `find_products` and found nothing, because that product isn't in
    this catalogue, so `add_to_draft` never ran.
  - The first Claude `clear_draft` was `confirmation_refused`.
  - ChatGPT stopped after `confirmation_requested`.

  On the retry with a real product, every write ended in `ok`.
- **A "not found" is logged as an error.** `get_order SO-1001` was my mistake: this data
  has SO-0001 to SO-0125. The server answered correctly, but audit_log counts it as `error`,
  so error-rate alerts must allow for user mistakes.
- **Bindings don't inherit across Wrangler environments.** One missed binding in staging
  would silently use nothing, or production's resource if an id was copied. The environment
  check makes that a CI failure.
- **A rollback is code only.** It doesn't undo migrations, data or secrets, so migrations
  stay additive and go in before the deploy.
- **Neon's branch limit shaped the setup.** One branch per environment per step uses up the
  Free plan's 10 branches quickly.

## Practice

Practice: 1 C, 2 A, 3 B, 4 C, 5 B, 6 A, 7 D, 8 C, 9 D, 10 A

## Reflection

- **What I learned:** Production deploys should always go through a CI/CD pipeline. Project memory gives new threads the context they need. Rollback and bug fixing are separate processes. Every AI client must be tested on its own. Secrets belong in secure, per-environment storage. Backward compatibility matters. Monitoring helps decide what to do after a release. Token audience and environment configuration are an important part of security. Automated evals need enough credits and proper access.
- **What was hard and how I got past it:** Neon's 10-branch Free plan limit, which I handled by deleting old dev branches myself. Bindings that Wrangler does not inherit, where one wrong id could point staging at production data, which I guarded with the `check:environments` CI check. Per-environment secrets and token audiences, where a staging token correctly gets 401 on production. Write tools that failed at first (a missing product and a refused confirmation), whose real cause I found in the audit log, not in the model's reply. Rollback, which restores code but not migrations, data or secrets. And the eval gate, which needs API credits, so without them it blocks the production deploy.
- **What I will learn next on my own:** I will learn more about CI/CD pipelines, automated testing, secure environment configurations, token authentication, rollback strategies and monitoring production deployments. I will also explore how to create and manage reusable Claude Code skills and eval tests on my own.
