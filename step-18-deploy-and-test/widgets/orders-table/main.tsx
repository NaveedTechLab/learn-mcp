// OrdersTable: the screen for list_orders.
//
// Data in: the structuredContent of list_orders (one page of orders, the
// total matching count and revenue, next_cursor).
// Data out: "Next page" calls list_orders AGAIN through the host
// (app.callServerTool), with the model's filters and the cursor. The call
// goes to /mcp with the user's own token, so the server re-checks the
// company on every page: the widget can never ask for another company's rows.
//
// Every customer name, city and order number is shown as TEXT by React's
// normal rendering, never as HTML (book lesson 20.7: the data may hold page code).
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { formatCount, formatMoney } from "../shared/format";
import { resultText, type ToolResultLike, useWidget } from "../shared/useWidget";
import "../shared/styles.css";

interface OrderRow {
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  total: number;
}

interface OrdersPage {
  orders: OrderRow[];
  next_cursor: string | null;
  matching: { orders: number; revenue: number };
}

/** The filters list_orders accepts, copied from the model's call so every page uses the same ones. */
const FILTER_KEYS = ["from", "to", "customer", "product", "page_size"] as const;

function OrdersTable() {
  const { app, isConnected, connectError, data, setData, input, toolError, setToolError, cancelled } = useWidget<OrdersPage>("orders-table");
  const [loading, setLoading] = useState(false);
  // Earlier cursors, so "Previous page" can go back. The first page has no cursor.
  const [history, setHistory] = useState<Array<string | undefined>>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);

  async function loadPage(next: string | undefined, back: boolean) {
    if (!app) return;
    setLoading(true);
    try {
      const args: Record<string, unknown> = {};
      for (const key of FILTER_KEYS) if (input[key] !== undefined) args[key] = input[key];
      if (next) args.cursor = next;
      const result = (await app.callServerTool({ name: "list_orders", arguments: args })) as ToolResultLike;
      if (result.isError) {
        setToolError(resultText(result) || "Could not load that page.");
        return;
      }
      setToolError(null);
      setHistory((h) => (back ? h.slice(0, -1) : [...h, cursor]));
      setCursor(next);
      setData(result.structuredContent as unknown as OrdersPage);
    } catch {
      setToolError("The page could not be loaded. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }

  if (connectError) return <p className="error">This widget could not connect to the chat app. The orders are in the text answer.</p>;
  if (cancelled) return <p className="muted">The request was cancelled.</p>;
  if (!data) return <p className="muted" aria-live="polite">{toolError ? <span className="error">{toolError}</span> : isConnected ? "Loading orders…" : "Connecting…"}</p>;

  const filters = FILTER_KEYS.filter((k) => k !== "page_size" && input[k] !== undefined).map((k) => `${k}: ${String(input[k])}`);

  return (
    <section className="card" aria-label="Orders">
      <h1>Orders</h1>
      <p className="muted">
        {formatCount(data.matching.orders)} order(s) match, revenue {formatMoney(data.matching.revenue)}
        {filters.length ? ` · ${filters.join(" · ")}` : ""}
      </p>
      {toolError && <p className="error" role="alert">{toolError}</p>}
      {data.orders.length === 0 ? (
        <p className="muted">No orders match these filters.</p>
      ) : (
        <div className="scroll">
          <table>
            <caption className="sr-only">Orders, newest first</caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col">City</th>
                <th scope="col" className="num">Lines</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {data.orders.map((o) => (
                <tr key={o.order_no}>
                  <td>{o.order_no}</td>
                  <td>{o.order_date}</td>
                  <td>{o.customer}</td>
                  <td>{o.city}</td>
                  <td className="num">{o.lines}</td>
                  <td className="num">{formatMoney(o.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="toolbar">
        <button type="button" disabled={loading || history.length === 0} onClick={() => loadPage(history[history.length - 1], true)}>
          Previous page
        </button>
        <button type="button" disabled={loading || !data.next_cursor} onClick={() => loadPage(data.next_cursor ?? undefined, false)}>
          Next page
        </button>
        <span className="muted" aria-live="polite">{loading ? "Loading…" : `Page ${history.length + 1}`}</span>
      </div>
    </section>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
