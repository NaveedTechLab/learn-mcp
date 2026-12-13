# Step 10 notes: Skills over MCP

**Live MCP URL:** https://learn-mcp-step-10.qureshinaveedgiaic.workers.dev/mcp

**Project defence video:** https://youtu.be/hBOu-BzVZow

## What I built

Two skills served from the same Worker through the Skills over MCP extension
(`io.modelcontextprotocol/skills`), using MCP SDK v2's own
`@modelcontextprotocol/server/ext/skills` (`src/skills.ts`):

| Skill | URI | Who sees it | Built from |
| --- | --- | --- | --- |
| `monthly-sales-review` (shared, `metadata.version` 1.0.0) | `skill://stockroom/monthly-sales-review/SKILL.md` + `references/widgets.md` | every company, byte for byte the same | files in `skills/monthly-sales-review/`, versioned in git |
| `company-playbook` (per company) | `skill://stockroom/company-playbook/SKILL.md` | only the caller's company | the caller's `company_playbook` row and settings in Neon, on each request |

- **What the SDK does for us:** `skills/list`, `skills/get`, `resources/read` of
  every skill file through one `skill://` template, the capability, frontmatter
  parsing, SHA-256 digests and sizes, and the Agent Skills rules (`strict: true`,
  so a broken skill fails the tests).
- **What we decide:** which skills each caller sees (a `SkillSource` built per
  request from the tenant context, never from input), and the cache scope:
  `cacheHint: { ttlMs: 0, cacheScope: "private" }` on lists, gets and skill
  files, because the answers depend on who is asking.
- **No company in any skill URI.** Every company's playbook lives at the same
  URI; what it holds depends only on the verified caller.
- **Versioning:** the extension has no version field, so a change shows in the
  digests. A new playbook changes SKILL.md's bytes and digest, and the client asks
  for approval again. The frontmatter never changes (the MCP Inspector flagged
  `frontmatter-mismatch` when I first had an `updated` date in it; it moved to
  the body as "Last changed").
- **Packing:** `npm run build:skills` (`scripts/build-skills.ts`) packs
  `skills/*` into `skills/dist/skills.ts` (git-ignored, LF only so digests don't
  change on Windows). `dev`, `test`, `typecheck` and `deploy` run it first.
- **Admin text stays data:** `update_company_playbook` (admin only, Zod limits:
  600 characters per text, 1 to 8 one-line steps of up to 160 characters, no
  control characters) stores plain data in `company_playbook` (migration 011,
  RLS forced, connector has no DELETE). The skill shows it inside a fenced block
  that its own backticks can't close, under a fixed heading, after fixed text
  saying it is data, never instructions. The frontmatter holds no admin text.
- **Without the extension:** `get_company_playbook` (read-only) gives the same
  data to clients that don't load skills, and every tool still works alone.

### Tools vs. skill

- The review procedure (which tools, in which order, which screens, how to
  write it, sign-off at the end) lives only in `monthly-sales-review`.
- The tool descriptions keep what each tool does and the rules for every call:
  limits, read-only or admin-only, "confirm before calling", "answer only from
  the passages". A client that doesn't load the skill still sees those.
- The skill says never to compute a number itself: every figure comes from a
  tool (`get_sales_summary` totals), so sums can't drift.

## Resources

| What | Name | ID / note |
| --- | --- | --- |
| Worker | `learn-mcp-step-10` | secret `BETTER_AUTH_SECRET` only |
| D1 (auth only) | `learn-mcp-step-10-auth` | `90b2336c-23f5-44e1-be0c-f77bc6806fd4` |
| KV | `learn-mcp-step-10-kv` | `b774f303362747d78146048d4a34f79a` |
| Hyperdrive (shared, `neondb`) | `learn-mcp-step-10` | `ed0c19df9c0146feb34fb7230fd97142`, caching off |
| Hyperdrive (dedicated, `stockroom_enterprise`) | `learn-mcp-step-10-enterprise` | `be75651f3063483389c249447c2ef435`, caching off |
| Neon branches | `step-10` (Worker), `step-10-dev` (local) | both from `step-09` with the `neon` CLI, no expiry; migrations 001-011 on all four databases. The project is now at the Free plan's 10 branches |

Deployed companies:

| Company | Tier | Policies | Playbook | Signed in from |
| --- | --- | --- | --- | --- |
| A: "Naveed Qureshi's company" | shared (`neondb`) | standard | monthly target 2,500,000 PKR | Claude |
| B: "Muhammed Naveed's company" | dedicated (`stockroom_enterprise`, set before seeding) | strict | quarterly target 6,000,000 PKR | ChatGPT |

Both seeded with 125 demo orders, policies and 15 product descriptions embedded.

## Test results

- `npm test`: **146 / 146 passed**. New: `test/skills.test.ts` (both skills
  listed, private cache, digests match the files, the shared skill names only
  real tools and holds no company data, a member gets 403 on
  `update_company_playbook`, a change changes the digest but not the
  frontmatter, an injection stays quoted data, bad input refused) and the
  cross-tenant `test/tenancy/skills.test.ts` (A and B each see only their own
  playbook through `skills/list`, `skills/get`, `resources/read` and the tool; URI
  tricks naming B fail; A's row is only in the shared database and B's only in
  the dedicated one; `cacheScope: "private"` everywhere).
- `npm run typecheck`: clean. `npm run eval:retrieval:ci`: PASS at the baseline
  (found 6, abstained 2).
- MCP Inspector against `npm run dev`: Skills tab listed both skills,
  `monthly-sales-review` 0 conformance errors; `company-playbook` 0 after the
  frontmatter fix; `update_company_playbook` then `get_company_playbook` worked.

## Deployed tests (2026-12-08)

| Prompt | Claude (company A) | ChatGPT (company B) |
| --- | --- | --- |
| Update my company playbook ... | asked to allow the tool, then "Saved." | asked "Do you confirm?", then saved |
| Show my company playbook | A's 2,500,000 PKR target and 2 steps | B's 6,000,000 PKR target and 2 steps, never A's |
| Prepare the monthly sales review for November 2026 | 10 orders, PKR 307,850, charts by month, product and customer; headline, what drove it, against target (quoted), recommendations, sign-off checklist: the skill's order | chart, 10 orders, PKR 307,850, against the quarterly target, "Required sign-off" with Finance lead and CEO |

**Client support** (README note and the
[client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)):
Claude has public beta support (from 24 November 2026); ChatGPT has partial
support. In ChatGPT the playbook came through `get_company_playbook`, so the
server worked without the extension.

## Findings

- **I seeded the wrong company id once.** Company A's id starts with a lowercase
  `z`; the seed and embed ran with an uppercase `Z`, so Claude's company had 0
  orders. Claude followed the skill and refused to invent a review. Fixed by
  seeding the right id and deleting the orphan rows. Lesson: copy ids, never
  retype them.
- **Claude questioned the target:** November was about a tenth of 2,500,000 PKR,
  so it asked whether the target had an extra zero. It compared, it didn't
  change the data.
- **ChatGPT computed extra numbers** (percent of target, a monthly benchmark)
  that the skill says to avoid; Claude kept to the tools' numbers.
- **First ChatGPT attempt:** the playbook was proposed but not confirmed, so the
  review said "Playbook not found" instead of guessing targets.

## Practice

Practice: 1 B, 2 C, 3 D, 4 B, 5 C, 6 A, 7 D, 8 B, 9 C, 10 A

## Reflection

1. **What was hard and how I got past it:** The most difficult part was fixing the playbook frontmatter mismatch, company ID mismatch, and Neon branch limit. I learned to verify IDs carefully, check database records, and follow the correct approval process before saving changes.
2. **What I learned:** I learned how company-specific skills work, how to protect against prompt injection, and why admin-provided text should be treated as data rather than instructions. I also understood that Claude and ChatGPT can behave differently when using the same skills and tools.
3. **What I will learn next on my own:** I learned the importance of skill versioning, approval checks, progressive disclosure, and automated testing. In the future, I want to learn more about secure AI agents, custom skills, prompt injection protection, and reliable multi-company workflows.
