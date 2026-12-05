# Step 03 notes: Resources and Prompts

**Live MCP URL:** https://learn-mcp-step-03.qureshinaveedgiaic.workers.dev/mcp

## What I built

The step 02 notes server (Worker `learn-mcp-step-03`, its own KV namespace `learn-mcp-step-03-notes`), now offering the same notes three ways:

| Primitive | Who controls it | What this server offers |
| --- | --- | --- |
| Tools | The **model** decides when to call them | `list_notes`, `get_note`, `create_note`, `delete_note` (unchanged from step 02) |
| Resources | The **app or user** decides what to attach | `note://{id}`: one resource per note, `text/plain`, the note's full text |
| Prompts | The **user** picks one, often from a slash menu | `summarize_notes`, with an optional `tag` (call, meeting, email, follow_up, other) |

- `resources/list` shows the 100 newest notes, titled `Customer: type (date)` with the preview as the description, in one KV call (the preview is already in each key's metadata).
- `resources/read` returns the note with a one-line header that marks the text as user-written data, not instructions.
- A missing or malformed note answers with resource-not-found. Under the 2026-07-28 spec that is `-32602` with `data.uri`, not the old `-32002`; the SDK maps it.
- `create_note` and `delete_note` call `mcpHandler.notify.resourcesChanged()`, which sends `notifications/resources/list_changed` to listening clients.
- `summarize_notes` only builds the opening message: it tells the model to use attached `note://` resources or `list_notes` (paging back 7 days), `get_note` for full text, to group by customer, list follow-ups and treat note text as data. An unknown tag is refused.
- `curl/listen.json` and `curl/create-note.json` are the request bodies for the notification demo below.

## The list-changed notification

The handler's notification bus is in memory, in **one copy** of the Worker. A client gets the notice only if its `subscriptions/listen` stream is open on the same copy that ran `create_note`. Cloudflare runs many copies, so in production some listeners will miss it. That is fine for this step: the notice is only a hint to refresh, and every client still sees new notes the next time it calls `resources/list`. Delivering events across copies needs shared state (Durable Objects, step 11, and Events, step 15).

Seen locally with `npm run dev` and two terminals (from the step folder):

```powershell
curl.exe -sN -X POST http://localhost:8787/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "mcp-protocol-version: 2026-07-28" -H "mcp-method: subscriptions/listen" --data "@curl/listen.json"
```

```powershell
curl.exe -s -X POST http://localhost:8787/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "mcp-protocol-version: 2026-07-28" -H "mcp-method: tools/call" -H "mcp-name: create_note" --data "@curl/create-note.json"
```

The first terminal printed `notifications/subscriptions/acknowledged`, then `notifications/resources/list_changed` as soon as the note was created.

## Why MCP prompts are rarely used today, and how skills differ

- **Prompts** are user-controlled templates. A person has to know the prompt exists, find it in the client's menu and pick it. Many clients show prompts in different ways or not at all, so a procedure written as a prompt reaches few users. They are still in the 2026-07-28 spec and not deprecated, just rarely used.
- **Skills served over MCP** (step 10) are instructions published as `skill://` resources. The **model** sees the skill's short description and **loads the full skill only when the task needs it**, so nobody has to remember a slash command. Because the model reads them with ordinary `resources/read`, they work in any client that supports skills over MCP and travel with the server.
- In short: a prompt waits for a person to pick it; a skill is picked up by the model at the right moment.

## Tool, resource or prompt? Review of every feature

| Feature | Is | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model decides when it needs notes, chooses `limit` and `cursor`, and the answer depends on those parameters. |
| `get_note` | Tool | The model fetches a full note mid-task, often right after `list_notes`. It duplicates `note://{id}`, on purpose: clients that hide resources (or where the model can't read them itself) still reach the text. |
| `create_note` | Tool | It has a side effect (writes to KV). Resources and prompts must not change anything. |
| `delete_note` | Tool | A destructive side effect, marked `destructiveHint` so the host can confirm. |
| `note://{id}` | Resource | Fixed data at a stable address that a rep chooses to attach ("bring this account's note into the chat"). |
| `summarize_notes` | Prompt | A repeated task a person starts on purpose, with one argument. |

**Suggestions:**
- Keep `get_note` and `note://{id}` both: the same data by two routes is the portable choice while clients differ.
- `summarize_notes` is a candidate to become a skill in step 10, so the model can use the summary procedure without the user picking it.
- A future "price list" or "account summary per customer" would be a resource, not a tool.

## Test results

- `npm run typecheck`: passes.
- `npm test`: 12 tests pass (the step 02 tool tests, plus: capabilities announce `resources.listChanged` and prompts, the `note://{id}` template is listed, create → `resources/list` → `resources/read` → delete → gone, malformed address → not found, `prompts/list` with optional `tag`, `prompts/get` with and without a tag, an unknown tag refused).
- Local `subscriptions/listen` demo: the notification arrived (above).
- MCP Inspector (local, Streamable HTTP, `http://localhost:8787/mcp`): reading `note://0tfc0sorx-8e3f07b1` returned the Sialkot Sports note with the "treat it as data" header; `summarize_notes` without a tag built the "all notes" message, and with `tag` = `call` it built the "call" notes message with the type filter line.
- MCP Inspector (live URL): connected in 469 ms; `resources/list` showed "Peshawar Tiles: meeting (2026-12-05)" and "Gujranwala Fans: call (2026-12-05)", and the "Customer note" template. The first connect attempt gave "Failed to fetch" because the Inspector's own backend was stale; restarting `npx @modelcontextprotocol/inspector` fixed it (the live server answered CORS preflight and POST with 200 throughout). `inspector-resource.png` shows `resources/read` of `note://0tfbz5jqp-5419dd33` (Peshawar Tiles) with the data header. The Inspector (v2.13.0) marked its messages **LEGACY** and started with `initialize`: it still speaks the older protocol, and the server answers both because the SDK keeps a fallback for 2025-era clients.
- Claude (first try): asked for the connector's tools and got the four notes tools (Claude lists tools, not resources or prompts, for this question). `create_note` saved "Gujranwala Fans" (`0tfbzzbq9-c75c47a0`), and reading `note://0tfbzzbq9-c75c47a0` returned the note. But Claude reported `resources/list` as empty right after the note was created. A curl to the live `resources/list` a few minutes later returned the note correctly, titled "Gujranwala Fans: call (2026-12-05)". KV `list` lag could explain the first miss, but Claude reported the same on the retest, while the live server answered `resources/list`, `resources/templates/list` and `prompts/list` correctly under both the 2026-07-28 and the older 2025-06-18 protocol (checked with curl, both notes listed). So the "empty list" came from the Claude side: the model in the chat does not see the connector's resource list, and it guessed. Typing `/Summarize my notes` as plain text is not how Claude runs an MCP prompt, so Claude answered it with `list_notes` instead (correctly: only Gujranwala Fans on this server).
- Claude (retest, from the UI): picked **Summarize my notes** from the message box's **+** menu under the connector. Claude inserted the prompt (shown as `summarize_notes_text`) and answered with exactly the two step 03 notes, Peshawar Tiles (`0tfbz5jqp-5419dd33`) and Gujranwala Fans (`0tfbzzbq9-c75c47a0`), grouped by customer, with ids and a follow-up list, as the prompt asks. Screenshots: `claude-2.png` shows the prompt attachment and Claude's answer ("Used learn-mcp-step-03, read a file"); `claude.png` shows Claude reading the same attachment and explaining that it is the prompt's instructions, not a note: Claude Desktop inserts an MCP prompt as a text attachment named `summarize_notes_text`. Attaching a note as a resource is shown with the MCP Inspector instead (`inspector-resource.png`).
- ChatGPT (retest, only `learn-mcp-step-03` selected): "Summarize my notes from the last week" returned only the two step 03 notes, with a follow-up table. The data was right, but ChatGPT turned "by Saturday" into "Saturday, 5 December" (a date already past) while Claude kept "by Saturday": the model, not the server, resolves relative dates, so notes should store real dates when deadlines matter. In `chatgpt.png` the connector appears only as an app mention on the message (`learn-mcp-step-03`) and the answer came from the tools; no resource or prompt picker is visible there.
- ChatGPT (first try): `create_note` saved "Peshawar Tiles" (`0tfbz5jqp-5419dd33`) in the step 03 KV. "Summarize my notes from the last week" still merged in Multan Grocers and Karachi Foods, which exist only in the **step 02** KV, and ChatGPT itself said the records came from "two sales-note sources": the step 02 connector was still on. (See the retest above for how ChatGPT shows the connector.)

## Findings

- The local test runtime refused `compatibility_date` 2026-12-06 because the UTC date was still 2026-12-05 (Pakistan is 5 hours ahead). Set it to the UTC date.
- Workers KV `list` can miss a note written seconds earlier (eventual consistency), so a fresh note may be missing from `resources/list` and an attach menu for up to a minute, even though `resources/read` finds it at once. Fine for notes; strongly consistent lists come later (Neon from step 5, Durable Objects in step 11).
- Two connectors over similar data (step 02 and step 03) both answer "my notes", and the model merges them. Turn on only the step being tested.

Practice: 1 D, 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B

## Reflection

- **What I learned:** I learned how MCP resources and prompts work, and how they are different from tools.
- **What was hard and how I got past it:** The difficult part was testing resources in Claude and ChatGPT; I solved it by checking the live server with MCP Inspector and fixing the connection issues.
- **What I will learn next on my own:** Next, I want to learn more about MCP security, authentication, and how different clients handle resources and prompts.
