# Changelog

Every production release of `learn-mcp-step-21` (Stockroom Inventory), newest
first (RELEASE.md, step 2). Versions follow semver: a removed or renamed tool
or field is a major change and needs a transition.

## 1.0.0 (2026-12-11)

First release of Stockroom Inventory, built from the sales server of steps 1
to 20 with the sales parts removed.

- **Core:** stock levels from a movement ledger (`list_stock`, `get_product`),
  suppliers (`list_suppliers`), purchase orders with an approval threshold
  (`create_purchase_order`, `get_purchase_order`, `list_purchase_orders`,
  `approve_purchase_order`, `receive_purchase_order`, `cancel_purchase_order`),
  stock changes (`record_stock_change`) and reorder rules (`set_reorder_rule`);
  four screens (stock table, PO card, reorder form, dashboard); companies,
  members, settings and the audit log; forced row-level security on every
  business table; confirmations for cancel, clear, settings and member
  removal.
- **Extra, Durable Objects:** a per-person purchase-order draft
  (`add_to_po_draft`, `view_po_draft`, `clear_po_draft`, `submit_po_draft`)
  and an exact per-person write limit (20 a minute).
- **Extra, self-serve billing:** Free, Pro and Team plans in Stripe test mode,
  monthly units counted per company, `get_my_plan` with its widget, and
  `upgrade_plan` through Stripe Checkout.
- **Migrations:** `001` to `006` (connector role, settings, inventory, audit
  log, billing, demo seed function).
