# Changelog

Every production release of `learn-mcp-step-18`, newest first (RELEASE.md, step 2).
Versions follow semver: a removed or renamed tool or field is a major change and needs a
transition.

## 1.0.0 (2026-12-10)

First production release of step 18.

- **Added:** staging and production environments, each with its own D1, KV, queues,
  Workflow, Hyperdrive configs, Neon branch and secrets.
- **Added:** CI/CD: tests on every push, staging deploy and live smoke test on `main`,
  tool-choice eval gate against staging, production after a manual approval.
- **Added:** `scripts/smoke.ts` (live tenancy and token-audience check),
  `evals/release-gate.json`, `TEST-PLAN.md`, `RELEASE.md`.
- **Changed:** nothing in the tools: the same 32 tools and 4 widgets as step 17.
