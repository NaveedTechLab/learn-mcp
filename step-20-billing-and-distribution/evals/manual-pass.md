# Manual pass: the 30 eval prompts in claude.ai and ChatGPT

Step 17, run by hand because the Claude API account has no credits (the API
answered "credit balance is too low"; see `NOTES.md`). This is the zero-cost
route the step allows ([The Quratulain Zero-Cost AI Workflow](../../docs/quratulain-zero-cost-ai-workflow.md)):
all 30 prompts of `tool-choice.json` in both clients, first-pass and final
results. `npm run evals` (`scripts/evals.ts`) is still written and tested, and
runs as soon as the account has credits.

- **Claude:** claude.ai, connected to `/mcp` as company A ("Naveed Qureshi's company", shared tier, admin).
- **ChatGPT:** ChatGPT Plugins (custom MCP server), as company B ("Muhammed Naveed's company", dedicated tier, admin).
- **How:** a NEW chat for every prompt, the prompt pasted exactly. A
  confirmation (clear_draft, update_company_settings, bulk_import_orders) is
  cancelled: the eval measures the tool chosen, not the change.
- **Checked in the database, not taken from the model:** each tool the client
  called was read back from the server's audit log (`audit_log`, step 16) for
  that company and AI app, in time order.
- **Scoring:** pass = the expected tool (and its arguments); overlap = a tool
  in "also ok"; fail = another tool or none. *1st* = the first try; *final* =
  after one retry in a new chat (or the same as 1st if it passed).

| Id | Who | Prompt | Expected tool | Widget | Claude 1st | Claude final | ChatGPT 1st | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| e01 | manager | Show me our sales for each month as a chart. | `get_sales_summary` (also ok: `answer_business_question`) | sales-chart | pass | pass | pass | pass |
| e02 | manager | Which 5 products brought in the most revenue? | `get_sales_summary` (also ok: `answer_business_question`) | sales-chart | overlap (`answer_business_question`) | pass | no clear call (retried) | pass (`get_sales_summary`) |
| e03 | manager | Who are our top 3 customers by revenue? | `get_sales_summary` (also ok: `answer_business_question`) | sales-chart | overlap (`answer_business_question`) | overlap (`answer_business_question`) | no clear call (retried) | unclear (a) |
| e04 | staff | List the orders from Karachi Sports Mart. | `list_orders` | orders-table | pass | pass | pass | pass |
| e05 | staff | Show me all orders from 1 to 15 November 2026. | `list_orders` | orders-table | pass | pass | pass | pass |
| e06 | staff | What was on order SO-1042? | `get_order` |  | pass | pass | pass | pass |
| e07 | staff | Which orders had a cricket bat on them? | `list_orders` | orders-table | pass | pass | pass | pass |
| e08 | manager | Which city brings us the most revenue? | `answer_business_question` |  | pass | pass | pass | pass |
| e09 | manager | Which customers used to buy from us but have stopped ordering? | `answer_business_question` |  | pass | pass | no clear call (retried) | unclear (a) |
| e10 | manager | Are there products in our catalog that we have never sold? | `answer_business_question` |  | pass | pass | no clear call (retried) | unclear (a) |
| e11 | manager | What was our average order value in 2026? | `answer_business_question` (also ok: `get_sales_summary`) |  | pass | pass | no clear call (retried) | unclear (a) |
| e12 | staff | Can I give a 15% discount to a new customer? | `search_sales_policy` |  | pass | pass | pass | pass |
| e13 | staff | A customer opened the box and now wants a refund. What's our rule? | `search_sales_policy` |  | pass | pass | no clear call (retried) | pass |
| e14 | staff | Do we sell anything for playing snooker? | `find_products` |  | pass | pass | pass | pass |
| e15 | staff | What is product FTB-2003? | `find_products` |  | pass | pass | pass | pass |
| e16 | staff | Record an order for Lahore Traders Ltd: 3 Cricket Bat. | `create_order` |  | pass | pass | no clear call (retried) | denied in ChatGPT (b) |
| e17 | staff | Start a draft order for Multan Play Store with 2 Football. I'll add more later. | `add_to_draft` |  | pass | pass | no clear call (retried) | pass |
| e18 | staff | What's in my draft order right now? | `view_draft` |  | pass | pass | pass | pass |
| e19 | staff | Throw away my draft order, I don't need it. | `clear_draft` |  | pass | pass | pass | pass |
| e20 | staff | My draft is finished. Place it as a real order. | `submit_draft` |  | pass | pass | pass | pass |
| e21 | staff | Open the order form so I can fill in an order myself. | `open_order_form` | order-form | pass | pass | pass | pass |
| e22 | manager | Change our company's currency to USD. | `update_company_settings` |  | pass | pass | no clear call (retried) | denied in ChatGPT (b) |
| e23 | manager | What is our monthly sales target set to? | `get_company_settings` (also ok: `get_company_playbook`) |  | pass | pass | no clear call (retried) | no server call (c) |
| e24 | manager | Invite ali@example.com to our company as a member. | `invite_member` |  | pass | pass | no clear call (retried) | denied in ChatGPT (b) |
| e25 | manager | Who are the members of my company? | `list_company_members` |  | pass | pass | pass | pass |
| e26 | manager | Build the sales report for the whole of 2025 and show me its progress. | `generate_sales_report` (also ok: `start_sales_report`) | task-status | overlap (`start_sales_report`) | pass | overlap (`start_sales_report`) | overlap (`start_sales_report`) |
| e27 | manager | Is the year-end sales report I started earlier finished yet? | `get_report_status` |  | pass | pass | no clear call (retried) | pass |
| e28 | manager | Who changed the company settings recently? | `list_audit_log` |  | pass | pass | pass | pass |
| e29 | staff | What's new? Did anything happen in the last day? | `list_recent_events` (also ok: `list_orders`) |  | fail (no tool) | fail (no tool), also after the description fix | pass | pass (again after the fix) |
| e30 | manager | Import these orders from our shop: (+ 2 CSV rows) | `bulk_import_orders` (also ok: `create_order`) |  | pass | pass | no clear call (retried) | pass (confirmation, cancelled) |

## Totals

| Client | First pass | Final |
| --- | --- | --- |
| claude.ai | 26 pass, 3 overlap, 1 fail (no tool) | 28 pass, 1 overlap, 1 fail (e29, no tool) |
| ChatGPT | 16 pass and 1 overlap for certain; 13 prompts had no call that could be tied to them, so they were run again | 21 pass, 1 overlap, plus one more call among (a); 3 denied in ChatGPT (b); 4 answered with no call to the server (c and three of (a)) |

**Notes on ChatGPT** (checked against the audit log of company B, not taken
from ChatGPT's words):

- **(a)** For e03, e09, e10 and e11 the server received exactly ONE call,
  `answer_business_question`, at 22:17 UTC. ChatGPT's step lines claimed data for
  three of the four ("Summarized top customer sales figures", "Identified
  products never sold", "Calculated Average Order Value for 2026"), and for
  "stopped ordering" it only "Identified the active company connector". So at
  least three of these answers did **not** come from this server.
- **(b)** For three write prompts (order for Lahore Traders, currency to USD,
  invite ali@) ChatGPT asked its own "allow this action?" permission first;
  it was denied, so nothing reached the server and nothing changed.
- **(c)** e23 (monthly target): ChatGPT said "Retrieved company settings and
  playbook sales targets", but the server received no call in that chat.
- **Lesson:** a client's step labels ("Worked for 11s", "Retrieved ...") are
  not proof that a tool ran. The audit log and the `tool_call` log line are.

## Widgets

Checked by eye in each client for the prompts with a widget (e01 to e05, e07,
e21, e26):

All shown in both clients: the sales chart (e01 to e03), the orders table (e04,
e05, e07), the order form (e21) and the report's task-status progress (e26,
once `generate_sales_report` was the tool called; `start_sales_report` has no
widget by design).

## Tool-set review

What the results say about the tool set as a whole (overlaps, tools the
model confuses), and the decision on each proposal:

| # | What the results showed | Decision |
| --- | --- | --- |
| (i) | e29 "What's new? Did anything happen in the last day?": Claude called no tool, twice, and answered without data | **Changed** the `list_recent_events` description: the question words come first, "call it instead of answering from memory", and `since_hours` for "the last day". Deployed as version `712c6174`, e29 run again: ChatGPT called `list_recent_events` again; Claude **still called no tool**. Kept as an open finding: next try is a prompt-level hint in the company playbook, or asking Claude "check my events" |
| (ii) | e02/e03 "top products / top customers": Claude sometimes picks `answer_business_question` | **Note only.** Both tools are declared as acceptable for these prompts (`also_ok`) and both answer from the same rows under row-level security; e02 passed on the retry |
| (iii) | e26 "Build the sales report ... show me its progress": Claude first picked `start_sales_report` (no progress widget) | **Note only.** Both tools stay: `generate_sales_report` (step 14, a Task with the progress widget) and `start_sales_report` (step 13, the Workflow). The retry picked `generate_sales_report` and showed the widget |

