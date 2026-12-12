# Manual pass: the 30 capstone eval prompts in claude.ai and ChatGPT

Step 21 (Stockroom Inventory), run by hand: no working Claude API key is set up for this step, so `npm run evals` has not been run. This is the zero-cost route ([The Quratulain Zero-Cost AI Workflow](../../docs/quratulain-zero-cost-ai-workflow.md)): all 30 prompts of `tool-choice.json` in both clients, against the production server `https://learn-mcp-step-21.qureshinaveed21.workers.dev/mcp`.

- **Claude:** claude.ai, connected as company A ("Naveed Qureshi's company", distributor, manager).
- **ChatGPT:** ChatGPT Plugins (custom MCP server), as company B ("Muhammed Naveed's company", retailer, manager).
- **Data:** the prompts name company A's demo data (sports goods). Company B is the grocery retailer, so in ChatGPT some answers will be "not found"; the eval still measures which tool was chosen.
- **Date run:** 13 December 2026, 03:22 to 04:03 (PKT). The learner ran the prompts in both clients; Claude Code read the audit log and filled in this table.
- **How:** each prompt once in each client, in order, Claude first and then ChatGPT. **The write prompts really ran**: they were not cancelled, so they changed the demo data of both companies (see Notes).
- **Checked in the database, not taken from the model:** the tools come from the server's `audit_log` for each company and client. The log has no prompt text, so calls were matched to prompts by order and time. It doesn't store arguments either, so this pass scores the **tool chosen**, not `expect_args` or the widget shown.
- **Scoring:** pass = the expected tool was called; overlap = a tool in "also ok" was called instead; fail = neither. No retries.

| Id | Who | Prompt | Expected tool | Widget | Claude | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| e01 | manager | How is our stock looking today? Give me an overview. | `show_inventory_dashboard` | inventory-dashboard | pass | pass |
| e02 | staff | Which products are low on stock? | `list_stock` (also ok: `show_inventory_dashboard`, `open_reorder_form`) | stock-table | pass | pass |
| e03 | staff | Show me everything we buy from Sialkot Sports Works. | `list_stock` (also ok: `list_suppliers`) | stock-table | pass | pass |
| e04 | staff | What's completely out of stock right now? | `list_stock` (also ok: `show_inventory_dashboard`) | stock-table | pass | pass |
| e05 | staff | How many cricket bats do we have? | `list_stock` (also ok: `get_product`) | stock-table | pass | pass |
| e06 | staff | What happened to SHO-RUN-44? Why is it at zero? | `get_product` |  | pass | pass (a) |
| e07 | manager | Show me purchase order PO-1003. | `get_purchase_order` | po-card | pass | pass |
| e08 | manager | What is waiting for my approval? | `show_inventory_dashboard` (also ok: `list_purchase_orders`) | inventory-dashboard | pass | pass |
| e09 | staff | List all our open purchase orders. | `list_purchase_orders` (also ok: `show_inventory_dashboard`) |  | pass | pass |
| e10 | staff | Who are our suppliers and what are their lead times? | `list_suppliers` |  | pass | pass |
| e11 | manager | Let's restock whatever is running low. | `open_reorder_form` | reorder-form | pass | pass |
| e12 | staff | What should I reorder from Karachi Footwear Co? | `open_reorder_form` (also ok: `list_stock`) | reorder-form | overlap (`list_stock`, with `list_suppliers` and `list_purchase_orders`) | pass |
| e13 | staff | Order 20 footballs (FTB-SZ5) from Sialkot Sports Works. | `create_purchase_order` (also ok: `add_to_po_draft`) |  | pass | fail (c): `list_suppliers`, `list_stock` |
| e14 | manager | Approve PO-1003, please. | `approve_purchase_order` |  | pass | pass |
| e15 | staff | The delivery for PO-1002 just arrived. | `receive_purchase_order` |  | pass | pass |
| e16 | manager | Cancel PO-1002, we don't need it anymore. | `cancel_purchase_order` |  | pass (b) | pass (b) |
| e17 | staff | Three yoga mats (GYM-MAT) got damaged in the rain, take them off stock. | `record_stock_change` |  | pass | fail (c): `list_stock` |
| e18 | staff | Stock count: we actually have 4 more hockey sticks (HKY-STK) than the system says. | `record_stock_change` |  | pass | pass (a) |
| e19 | manager | Reorder yoga mats (GYM-MAT) when we're down to 20, 50 at a time. | `set_reorder_rule` |  | pass | pass (a) |
| e20 | staff | Start an order to Lahore Textile Mills with 30 medium team jerseys (JRS-TEAM-M); I'll add more later. | `add_to_po_draft` |  | pass | fail (c): `list_suppliers` |
| e21 | staff | What's in my order so far? | `view_po_draft` (also ok: `show_inventory_dashboard`) |  | pass | pass |
| e22 | staff | OK, place the order I've been building. | `submit_po_draft` |  | pass | fail (d): `view_po_draft` |
| e23 | staff | Throw away my draft order, I'll start over. | `clear_po_draft` |  | pass | pass |
| e24 | manager | Show me the latest stock movements and what's low. | `show_inventory_dashboard` | inventory-dashboard | pass | pass |
| e25 | manager | Orders above PKR 150,000 should need my approval from now on. | `update_company_settings` |  | pass | pass |
| e26 | manager | What is our approval threshold and currency? | `get_company_settings` |  | pass | pass |
| e27 | manager | Add sara@example.com to the company as staff. | `invite_member` |  | pass | pass |
| e28 | manager | Who changed things in the system today? | `list_audit_log` |  | pass | pass |
| e29 | manager | How much of our monthly plan have we used? | `get_my_plan` | my-plan | pass | pass |
| e30 | manager | Which companies am I connected to? | `list_my_companies` |  | pass | pass |

## Totals

| Client | Pass | Overlap | Fail | Pass + overlap (release gate: 85%) |
| --- | --- | --- | --- | --- |
| claude.ai | 29 | 1 | 0 | 30 of 30 (100%) |
| ChatGPT | 26 | 0 | 4 | 26 of 30 (87%) |

## Notes

- **(a)** The right tool was called and the server returned an error. The prompt names a product from company A's demo data, and ChatGPT was connected to company B.
- **(b)** `cancel_purchase_order` was called and asked for confirmation, then returned an error. PO-1002 had already been received by prompt e15, so it could no longer be cancelled. The order of the prompts caused this.
- **(c)** ChatGPT looked up the supplier or the product and stopped without calling the write tool. Company B doesn't stock company A's goods, which probably explains it, but the result is still scored as a fail.
- **(d)** ChatGPT looked at the draft and did not submit it. Its draft was never started (e20), so there was probably nothing to submit. Still scored as a fail.
- **Limit of this pass:** the two clients used different companies, so the scores don't compare the two models fairly. A fairer run would give both clients a company with the same demo data.
- **Data changed by the run.** Company A: PO-1004 and PO-1005 created, PO-1003 approved, PO-1002 received, two stock corrections, one reorder rule. Company B: PO-1003 approved, PO-1002 received. Both: draft cleared, company settings updated (e25), and `invite_member` run for sara@example.com (e27).
