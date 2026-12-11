import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by `npm run build:widgets` (scripts/build-widgets.ts): each widget is
// ONE self-contained HTML page, its React code and CSS inlined.
import { myPlanHtml, orderFormHtml, ordersTableHtml, salesChartHtml, salesDashboardHtml, taskStatusHtml } from "../widgets/dist/widgets";

// The fixed screens of this step (book lesson 20.10: the model picks
// one fixed screen per request and fills it with data; it never writes HTML).
// A tool points to its screen with _meta.ui.resourceUri (src/tools.ts); the
// host reads that ui:// resource and shows it in a sandboxed iframe.
//
// The pages hold NO company data: they are the same for every caller, and
// the data arrives afterwards in the tool result, which the server scoped to
// the caller's company. That is why they are safe to register for everyone.
export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  // Step 14: a report task's progress, then the finished report.
  taskStatus: "ui://stockroom/task-status.html",
  // Step 19: the intent-driven dashboard, composed from approved panels.
  salesDashboard: "ui://stockroom/sales-dashboard.html",
  // Step 20: plan and usage. No checkout inside: the upgrade link opens outside.
  myPlan: "ui://stockroom/my-plan.html",
} as const;

const PAGES = [
  { name: "Orders table", uri: WIDGET_URIS.ordersTable, html: ordersTableHtml, description: "A table of sales orders with next and previous page buttons." },
  { name: "Sales chart", uri: WIDGET_URIS.salesChart, html: salesChartHtml, description: "A bar chart of sales totals by month, product or customer." },
  { name: "Order form", uri: WIDGET_URIS.orderForm, html: orderFormHtml, description: "A form to record a new sales order." },
  { name: "Sales dashboard", uri: WIDGET_URIS.salesDashboard, html: salesDashboardHtml, description: "A dashboard of 1 to 4 panels (key numbers, charts, tables, status lists) chosen for the user's question." },
  { name: "My plan", uri: WIDGET_URIS.myPlan, html: myPlanHtml, description: "The company's plan and this month's usage, with an upgrade link that opens Stripe outside the chat." },
  { name: "Task status", uri: WIDGET_URIS.taskStatus, html: taskStatusHtml, description: "A sales report task's progress, then the finished report." },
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
