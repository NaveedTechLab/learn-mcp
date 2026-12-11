# CLIENT.md: Stockroom Inventory – Rabia Sohail (proposed client)

> **Status: no client meeting was held for this submission.** Rabia Sohail is a
> prospective client. The discovery notes below are the questions I planned to
> ask, not her words; the proposal and price are my draft; no demo was given and
> no acceptance test was run with her. I left these as "Not done" rather than
> invent them.

## 1. Discovery notes (30-minute interview)

- **The business:** Rabia Sohail runs a small retail and wholesale business dealing in general merchandise and sports-related products. The business manages multiple products and suppliers, with a small team handling daily operations. Exact product and supplier counts are to be confirmed.
- **How they track stock today:** Stock records are maintained through Excel sheets and manual notes. Supplier orders and updates are sometimes communicated through WhatsApp. Staff have to check records manually before confirming stock availability.
- **What goes wrong:** Stock records are not always updated on time. Sometimes products run out before a new order is placed, while other products are ordered unnecessarily. It can also be difficult to track previous purchase orders and know which orders are still pending.
- **Who orders, who approves:** Rabia Sohail handles business decisions and approves major purchases. Staff members can check stock and prepare purchase orders, but approval should remain with the owner.
- **What they would ask the app, in their words:**
  1. "How much stock do we currently have?"
  2. "Which products are running low and need to be reordered?"
  3. "Show me the purchase orders that are still pending."
  4. "Which supplier did we last order this product from?"

*Note: These are proposed discovery questions, not verified direct client quotations.*

## 2. Proposal (one page)

- **Problem:** Manual stock management makes it difficult to maintain accurate inventory records, identify low-stock products and track supplier orders. The business needs a centralized system to reduce manual work and avoid unnecessary purchasing mistakes.

- **What we will deliver:** Stockroom Inventory set up for Rabia Sohail's company, including:
  - Company-specific products and supplier records.
  - Staff accounts and role-based access.
  - Live stock level tracking.
  - Low-stock identification.
  - Purchase order creation and approval.
  - Configurable purchase approval threshold.
  - Four interactive dashboard screens accessible through Claude or ChatGPT.
  - Secure separation of company data.

- **Out of scope:**
  - Full accounting software integration.
  - Automatic supplier payments.
  - Physical barcode scanner integration.
  - Native Android or iOS application.
  - Custom email and SMS notification service.

- **Timeline:** Approximately 5–7 working days after receiving the product catalog, supplier information and staff details.

## 3. Price

- **Pro plan:** $29/month, including 1,500 tool calls, after the free trial on the Free plan.
- **Estimated running cost:** Approximately $3/month per Pro company.
- **One-time setup fee:** PKR 25,000.

The setup fee covers importing the initial product catalog, adding supplier details, configuring stock thresholds, setting up staff access and testing the purchase-order workflow.

The monthly subscription covers ongoing access to the inventory system and its features.

## 4. Live demo: notes and feedback

**Not done: no demo was given to the client.** The planned demo was:

- **Date and who attended:** Not held.
- **What they would try:**
  - Viewing available stock.
  - Checking low-stock products.
  - Looking up supplier information.
  - Creating a purchase order.
  - Reviewing pending purchase orders.
  - Checking company-specific access.

- **What they liked:** Not recorded (no demo held).
- **What confused them or what they asked for:** Not recorded (no demo held).

## 5. Acceptance tests (in the client's words)

| # | The client says it works when… | Passed or failed | Notes |
|---|---|---|---|
| 1 | "I can see the correct stock quantity for every product." | Not run | Verify against actual inventory records. |
| 2 | "I can identify products that need reordering." | Not run | Check configured low-stock thresholds. |
| 3 | "I can create a purchase order for a supplier." | Not run | Test purchase-order creation. |
| 4 | "My staff cannot approve purchases above my approval limit." | Not run | Verify owner approval permissions. |
| 5 | "My company's stock and supplier information stays private." | Not run | Test company-level data isolation. |

**Client:** Rabia Sohail  
**Product:** Stockroom Inventory  
**Plan:** Pro – $29/month  
**Setup fee:** PKR 25,000  
**Project status:** Proposed only. No meeting, demo or acceptance test with the client yet.
