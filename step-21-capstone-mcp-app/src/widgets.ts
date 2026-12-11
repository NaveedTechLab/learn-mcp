import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts): each widget is
// ONE self-contained HTML page, its React code and CSS inlined.
import { inventoryDashboardHtml, myPlanHtml, poCardHtml, reorderFormHtml, stockTableHtml } from "../widgets/dist/widgets";

// The fixed screens of this step (book lesson 20.10: the model picks
// one fixed screen per request and fills it with data; it never writes HTML).
// A tool points to its screen with _meta.ui.resourceUri (src/tools.ts); the
// host reads that ui:// resource and shows it in a sandboxed iframe.
//
// The pages hold NO company data: they are the same for every caller, and
// the data arrives afterwards in the tool result, which the server scoped to
// the caller's company. That is why they are safe to register for everyone.
export const WIDGET_URIS = {
  stockTable: "ui://stockroom-inventory/stock-table.html",
  reorderForm: "ui://stockroom-inventory/reorder-form.html",
  poCard: "ui://stockroom-inventory/po-card.html",
  inventoryDashboard: "ui://stockroom-inventory/inventory-dashboard.html",
  // Plan and usage (the billing extra). No checkout inside: the upgrade link opens outside.
  myPlan: "ui://stockroom-inventory/my-plan.html",
} as const;

const PAGES = [
  { name: "Stock table", uri: WIDGET_URIS.stockTable, html: stockTableHtml, description: "A table of products with stock on hand, reorder point and status, with next and previous page buttons." },
  { name: "Reorder form", uri: WIDGET_URIS.reorderForm, html: reorderFormHtml, description: "Low-stock products grouped by supplier, with editable quantities and a Create purchase order button." },
  { name: "Purchase-order card", uri: WIDGET_URIS.poCard, html: poCardHtml, description: "One purchase order with its lines, status and expected date, with Approve and Mark received buttons." },
  { name: "Inventory dashboard", uri: WIDGET_URIS.inventoryDashboard, html: inventoryDashboardHtml, description: "A dashboard of 1 to 4 panels (key numbers and tables) chosen for the user's question." },
  { name: "My plan", uri: WIDGET_URIS.myPlan, html: myPlanHtml, description: "The company's plan and this month's usage, with an upgrade link that opens Stripe outside the chat." },
] as const;

export function registerWidgets(server: McpServer): void {
  for (const page of PAGES) {
    registerAppResource(server, page.name, page.uri, { description: page.description, mimeType: RESOURCE_MIME_TYPE }, async () => ({
      contents: [
        {
          uri: page.uri,
          mimeType: RESOURCE_MIME_TYPE,
          text: page.html,
          _meta: {
            ui: {
              // The page fetches nothing itself: every byte of code is inlined
              // and all data comes through tool calls via the host. So it asks
              // for NO network or resource domains (book lesson 20.6).
              csp: { connectDomains: [], resourceDomains: [] },
              prefersBorder: true,
            },
          },
        },
      ],
    }));
  }
}
