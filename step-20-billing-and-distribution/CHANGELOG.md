# Changelog

Every production release of `learn-mcp-step-20` (and before it `learn-mcp-step-19`), newest first (RELEASE.md, step 2).
Versions follow semver: a removed or renamed tool or field is a major change and needs a
transition.

## 1.2.0 (2026-12-11)

First production release of step 20.

- **Added:** plans (Free, Pro, Team) with monthly usage units checked on every tool call;
  `get_my_plan` with the my-plan widget; `upgrade_plan` (owners and admins) through a
  URL-mode elicitation to Stripe Checkout, test mode only; the Stripe webhook
  `POST /stripe/webhook`; a cost confirmation before a report that uses 10% or more of
  the month; the `BILLING_UPSELL` setting for a ChatGPT listing.
- **Changed:** a call over the plan's limit is refused with `limit_reached` (a new
  audit outcome). Queued imports and report runs stop when the plan is cancelled.
- **Migration:** `018_billing.sql`. No tool was removed or renamed.

## 1.1.0 (2026-12-10)

First production release of step 19.

- **Added:** `show_sales_dashboard`, an intent-driven dashboard of 1 to 4 approved panels
  (kpis, trend, top_products, top_customers, orders, lapsed_customers, draft, imports,
  reports) on the new `ui://stockroom/sales-dashboard.html` screen.
- **Changed:** the widgets share one library (`widgets/shared/components.tsx`); the
  `monthly-sales-review` skill (1.1.0) points overview questions at the dashboard.
- **Removed:** the staging environment (Free plan limits); production only.

## 1.0.0 (2026-12-10)

First production release of step 18.

- **Added:** staging and production environments, each with its own D1, KV, queues,
  Workflow, Hyperdrive configs, Neon branch and secrets.
- **Added:** CI/CD: tests on every push, staging deploy and live smoke test on `main`,
  tool-choice eval gate against staging, production after a manual approval.
- **Added:** `scripts/smoke.ts` (live tenancy and token-audience check),
  `evals/release-gate.json`, `TEST-PLAN.md`, `RELEASE.md`.
- **Changed:** nothing in the tools: the same 32 tools and 4 widgets as step 17.
