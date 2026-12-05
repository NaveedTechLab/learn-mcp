# Step 02 notes: Designing Good Tools

**Live MCP URL:** https://learn-mcp-step-02.qureshinaveedgiaic.workers.dev/mcp

## What I built

- A notes toolset for Stockroom's sales reps: `list_notes`, `get_note`, `create_note` and `delete_note` (`src/tools.ts`).
- Notes are stored in Workers KV (namespace `learn-mcp-step-02-notes`, binding `NOTES`), never in the Worker's memory.
- Every tool has a Zod input schema (required fields, length limits, an enum for the note type, a format check on ids), an output schema with `structuredContent` plus a short text summary, and annotations (`readOnlyHint` on the read tools, `destructiveHint` on `delete_note`).
- Errors come back as `isError: true` with what to do next, for example "No note has the id ... Call list_notes to see the notes and their ids."
- A deliberately bad tool for comparison in `src/bad-tools.ts` (not registered), explained in `TOOL-DESIGN.md`.
- Tests in the Workers runtime (`test/notes.test.ts`): tool list and annotations, create/get/list/delete, paging with a cursor, not-found error, invalid input. `npm run typecheck` and `npm test` (5 tests) pass.

## Local test (MCP Inspector)

- Connected to `http://127.0.0.1:8787/mcp` with Streamable HTTP (the first "Failed to fetch" was the Inspector's own backend not running; starting it again fixed it).
- `create_note`, `get_note` and `delete_note` worked, and the not-found id returned the clear error.
- Found a problem: with a value in the `cursor` field, `list_notes` returned "No more notes." although a note existed. Fixed the message so an empty page tells the model to call `list_notes` again without a cursor.

## Tool selection in Claude (claude.png)

| Prompt | Tool chosen | Right? |
| --- | --- | --- |
| Add a follow-up note for Lahore Traders: chase their unpaid invoice next week. | `create_note` (type `follow_up`) | Yes |
| What customer notes do we have so far? | `list_notes` | Yes |
| Note down that I called Ali at Karachi Foods today, he wants a price list on Friday. | `create_note` (type `call`) | Yes |
| Show me the full note about Karachi Foods. | `get_note` | Yes |
| The Lahore Traders matter is settled, remove that note. | `delete_note` | Yes |

Claude shows each tool's `title` ("Add a customer note", "Read one customer note"), not only its name.

## Tool selection in ChatGPT (chatgpt.png)

| Prompt | Tool chosen | Right? |
| --- | --- | --- |
| Note down that I met Sana at Multan Grocers today, she wants samples of the new rice range by Tuesday. | `create_note` (type `meeting`, id `0tfc35j7r-429dc159`) | Yes |
| What customer notes do we have so far? | `list_notes` (both notes with their real ids) | Yes |

Checked on the live server afterwards: the Multan Grocers note with the same id is in KV.

## What the first test run showed

- In my first chats neither Claude nor ChatGPT called the server at all. Both answered from their own **memory** and used their **built-in reminders** ("Remind me ..." created a scheduled reminder, and "remove that note" deleted or paused the reminder). The live KV stayed empty.
- Claude loads a connector's tools on demand. Once the tools were loaded ("Loaded learn-mcp-step-02"), every prompt picked the right notes tool.
- In a later fresh chat, Claude answered "Note down that I called Ali ..." from memory, because the same customer had come up in earlier chats. New customer names (Multan Grocers) gave a clean test.
- "Remind me" goes to the host's own reminder feature, not to `create_note`.

## Practice questions

<!-- Write your answers on one line before opening the answers, for example: Practice: 1 ?, 2 ?, ... -->

## Reflection

**What was hard and how I got past it:**

I faced some challenges while testing my MCP server. The Inspector kept showing a "Failed to fetch" error because its own backend was not running. I also found an issue where `list_notes` showed "No more notes" even though a note existed. Another challenge was that Claude and ChatGPT initially used their own memory and reminder features instead of our MCP tools. I solved these issues by checking the Inspector backend, testing pagination, enabling the connector properly, and using new customer names to get reliable test results.

**What I learned:**

I learned how to store customer notes in Cloudflare KV instead of server memory, how MCP tools use schemas, enums and annotations, and how Claude and ChatGPT discover and select tools. I also understood why clear tool descriptions and useful error messages are important.

**What I will learn next on my own:**

I want to learn more about how MCP tools handle pagination and how to use cursors properly when working with larger amounts of data. I also want to understand how to make my MCP server more secure by adding authentication and access control.
