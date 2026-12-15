# Step 00: Readiness Check — Learning Notes

Status: Done (all seven checks passed; notes committed, tagged `step-00-done` and pushed to my fork)

## Done when

I can demonstrate all seven readiness checks, verify the required tools,
complete the official assistant workflow requirement, and personally
review, commit, tag and push these notes to my own fork using GitHub Desktop.

## Environment

- OS: Windows 11
- Shell: PowerShell
- Editor: Zed
- Coding assistants: Claude Code (Code tab of Claude Desktop) for the
  Step 00 practical; Codex CLI earlier, read-only
- Fork: https://github.com/NaveedTechLab/learn-mcp
- Local folder: E:\hackathon\learn-mcp

| Tool | Version | Evidence |
| --- | --- | --- |
| Node.js | v24.11.1 | Claude ran `node --version` in the Code tab (2026-12-05) |
| npm | 11.6.2 | Claude ran `npm --version` in the Code tab (2026-12-05) |
| Git | 2.55.0.windows.1 | Claude ran `git --version` in the Code tab (2026-12-05) |
| Wrangler | 4.171.0 | Claude ran `npx --yes wrangler --version` in the Code tab (2026-12-05) |
| Codex CLI | 0.172.0 | Previously verified by learner; reported in chat |

Node.js is version 24 or later, as Step 00 requires. No Worker was deployed.

## Readiness checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Passed: local fork and GitHub Desktop setup verified; notes committed, tagged `step-00-done` and pushed with GitHub Desktop (the tag is on my fork) | Guided workflow explanations; book reading not confirmed |
| 2. Terminal | Demonstrated through learner-reported version checks and environment-variable practical, plus observed Wrangler output | Guided PowerShell explanations; book reading not confirmed |
| 3. Reading TypeScript | Passed guided reading assessment after corrections; code not executed | Step 00 code excerpts and explanations in chat |
| 4. HTTP, JSON and APIs | Passed based on learner-shared command output and answers | Guided HTTP and JSON explanations |
| 5. SQL basics | Passed guided reading assessment after corrections; query not executed | Step 00 tables, query and explanations in chat |
| 6. Keeping secrets safe | Passed guided assessment after corrections, including the ignore-rule exception | Repository `.gitignore` excerpt and guided explanations |
| 7. Working with Claude in a Claude project | Passed in the Code tab of Claude Desktop (the README's fallback, because projects had no local folder access on my account). See "Claude Code tab practical" below | 12.3 and 12.8 (permissions, plan); 16.1 (starting a skill yourself) |

## Evidence and corrections

### TypeScript

- `unknown` requires checking before type-specific operations.
- Quantity `2.5` fails `.int()`.
- `parse()` throws on validation failure; `safeParse()` returns a result
  with `success: false`.
- An async function returns a Promise.
- `fetch()` starts a request and returns a Promise; `await` obtains its
  fulfilled Response value or throws on rejection.
- The stock-service HTTP 404 message is:
  `Stock service answered 404`.

### HTTP and JSON

The learner ran:

`curl.exe -i https://api.github.com/repos/panaversity/learn-mcp`

Reported output:

- Status: `HTTP/1.1 200 OK`
- Header: `Content-Type: application/json; charset=utf-8`
- JSON body field: `"default_branch": "main"`

The learner identified 404 for a missing repository and explained that
the server must verify a bearer token before granting access.

### SQL

The final result of the official query is:

| name | sales |
| --- | --- |
| Karachi Foods | 500 |

The 300 and 200 orders pass the filter. Lahore Traders' 50 order does not.
No Lahore Traders group remains; the query does not generate a zero row.

`orders.customer_id` references `customers.id`.
Matching uses ID values, not row positions.

### Secrets

- Local real values belong in `.dev.vars`.
- `.dev.vars.example` contains placeholders only.
- The production command is `wrangler secret put NEON_URL`;
  it was discussed, not executed.
- A leaked key must be revoked and replaced.
- `.gitignore` does not untrack an existing tracked file or erase history.
- `!.dev.vars.example` is an ignore-rule exception, not a shell command.
  The learner correctly identified that the example file can be added to Git.
  The exception permits adding the file; it does not add it automatically.

### Human approval

The learner correctly refused a hypothetical `git push` request when
only local review had been authorized.

This demonstrates understanding of scope, not a technical audit of
Codex permissions.

### Assistant workflow evidence (2026-12-04)

Claude Desktop observations are learner-reported:

- The learner uses Claude Free and created a project with instructions
  requiring a plan and approval, and prohibiting commits and pushes.
- The learner pasted the project chat's response: it proposed a read-only
  plan and reported a separate Linux sandbox, no local Windows folder access,
  no GitHub connector, and no available `build-mcp-server` skill in its list.
  These capability statements were not independently tested in that chat.
- The learner reported that no Code tab was visible. This records the
  observed interface, not a claim about every Claude Free account.

Read-only evidence from this Codex session:

- PowerShell read local repository instructions and the bundled
  `.claude/skills/build-mcp-server/SKILL.md`.
- `Get-Location` returned `E:\hackathon\learn-mcp`; Git status showed
  the existing untracked `step-00-readiness-check/NOTES.md`.
- The assistant used the skill's deployment guidance and the repository
  instructions to recommend a remote Streamable HTTP MCP server on
  Cloudflare Workers. The learner correctly answered "remote http".
- This demonstrated reading and applying the skill file, not automatic
  skill-menu registration or skill invocation in Claude.
- The skill's linked Claude documentation export could not be fetched;
  its current contents were not verified.
- Session configuration permits workspace writes but has protected paths
  and network restrictions. The practical itself authorized only read-only
  work, and made no file changes. This is not a full security audit or proof
  of settings in a separate Codex CLI window.
- Authenticated GitHub, Cloudflare and Neon account access was not tested.

This Codex evidence was superseded by the Claude Code tab practical below.

### Claude Code tab practical (2026-12-05)

Taken in the Code tab of Claude Desktop with the `learn-mcp` folder open,
which the Step 00 README allows when projects can't reach the local folder.

- **Never commit or push.** The repo's `CLAUDE.md` (which imports
  `AGENTS.md`) tells Claude never to commit or push. Claude made no commit;
  `git status` showed only the untracked `NOTES.md`.
- **Plan before acting.** Claude showed a task list (read the checks, run
  the practical, update notes, hand off the commit) before running anything.
- **Skill started by me.** On the second try I typed `/` and picked
  `build-mcp-server` myself (the first try picked `build-mcp-app` by
  mistake). It answered "a remote Streamable HTTP MCP server" and edited
  no files. Claude added that the bootcamp uses `createMcpHandler`, not the
  deprecated `McpAgent` shown in the skill's Cloudflare reference.
- **Permissions check.** I asked which permissions, folders and accounts
  Claude can use. It reported: auto mode on; working folder
  `E:\hackathon\learn-mcp`, but shell commands run with my Windows user's
  rights; `git` uses my machine's credentials, so "never push" is an
  instruction, not a technical block; several unrelated connectors on;
  Cloudflare and Neon login not checked. Afterwards I turned off auto
  mode and the unrelated connectors (least access).
- **Approving a command myself.** While auto mode was on, no approval
  prompt appeared. After I turned it off, Claude asked to run
  `npx wrangler whoami` (read-only), an approval dialog appeared, and I
  chose **Allow**. It reported that Wrangler is not logged in to Cloudflare;
  I'll run `wrangler login` in Step 01.

## Pending work

- Optional: add deny rules for `git commit` and `git push` in
  `.claude/settings.local.json` so the rule is enforced, not just stated.
- Done: reviewed and committed the notes myself in GitHub Desktop, tagged `step-00-done`, and pushed the commit and tag to my fork (both visible on GitHub).

## Bootcamp skills check (2026-12-16)

The bootcamp added two skills of its own after I finished step 00, so I added them and ran the
setup prompt from instruction 2 again.

- **Uploaded to my Claude account** (Customize → Skills): `work-checker-skill.zip` and
  `practice-questions-skill.zip` from `skills/`.
- **Self-tests**, run by Claude in a claude.ai chat: work-checker **38 of 38 passed**,
  practice-questions **29 of 29 passed**.
- **What that chat could use:** work-checker and practice-questions. build-mcp-server,
  build-mcp-app and build-mcpb were not on my account there; I used them from the repo in the
  Code tab of Claude Desktop while building steps 01 to 21.
- **Versions in that chat** were Claude's cloud workspace, not my computer (Node v22.23.5, no
  `cf`), so they don't count for this step. **On my computer:** Node v24.22.3 (updated from v24.11.1 on 2026-12-16).
- **`npx cf`:** `npx cf@1.1.0 --version` prints **1.1.0** on my computer (2026-12-16). I checked
  first that the npm package `cf` is Cloudflare's own (repository `cloudflare/cf`, published by
  Cloudflare's Wrangler team). It runs from npx's cache, not a global install, as
  `docs/cloudflare-cli-with-your-agent.md` asks. npm warned that `cf` wants Node 24.22 or later
  (`^24.22.0`) while I had 24.11.1, so I updated Node to **v24.22.3**; after that
  `npx cf@1.1.0 --version` prints 1.1.0 with no warning. My built
  steps use Wrangler 4.171.0, because the bootcamp moved to `cf` on 8 December 2026, after they
  were built.

## Limits of verification

- No application was built, tested or deployed during these checks.
- GitHub Desktop observations were confirmed by the learner.
- Git could not read the user-level global ignore file due to permissions.
- Book reading for checks 1 and 2 is not confirmed.

## Reflection

- **What I learned:** I learned how to use Claude Desktop's Code tab to work with a local project when Claude could not access the project folder directly. I also understood the difference between `parse()` and `safeParse()`, how `customer_id` identifies the correct database record, and why leaked API keys must be revoked and replaced. I learned that `.gitignore` prevents files from being included in future Git commits but does not remove secrets from previous Git history.
- **What was hard and how I got past it:** The biggest challenge was getting Claude to access the correct project folder. I solved this by using Claude Desktop's Code tab. I also initially selected the wrong skill, `build-mcp-app`, before correcting it to `build-mcp-server`. Another difficulty was that approval prompts were not appearing because auto mode was enabled. I turned it off and manually approved the required command. I also disabled unnecessary connectors and checked the TypeScript, SQL, and secrets-related issues until the checks passed.
- **What I will learn next on my own:** I want to learn more about secure development practices, Git history management, API key protection, and database validation. I will also improve my understanding of MCP server development, TypeScript, and SQL. My goal is to become more independent in choosing the right tools, reviewing AI-generated code, identifying security risks, and verifying changes before running or deploying them.
