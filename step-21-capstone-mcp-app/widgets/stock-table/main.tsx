// StockTable: the screen for list_stock.
//
// Data in: the structuredContent of list_stock (one page of products with
// stock on hand, reorder point and status, plus the match counts).
// Data out: "Next page" and "Previous page" call list_stock AGAIN through the
// host (app.callServerTool) with the model's filters and another page number.
// The call goes to /mcp with the user's own token, so the server re-checks the
// company on every page: the widget can never ask for another company's rows.
//
// Every product and supplier name is shown as TEXT by React, never as HTML
// (book lesson 20.7: the data may hold page code).
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { formatCount, formatMoney } from "../shared/format";
import { resultText, type ToolResultLike, useWidget } from "../shared/useWidget";
import "../shared/styles.css";
import "../shared/components.css";

interface StockRow {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  reorder_point: number;
  status: "ok" | "low" | "out";
  supplier: string;
  stock_value: number;
}

interface StockPage {
  rows: StockRow[];
  total: number;
  low: number;
  out: number;
  page: number;
  page_size: number;
  has_more: boolean;
}

/** The filters list_stock accepts, copied from the model's call so every page uses the same ones. */
const FILTER_KEYS = ["search", "only", "supplier", "page_size"] as const;
const STATUS_LABEL = { ok: "OK", low: "Low", out: "Out" } as const;

function StockTable() {
  const { app, isConnected, connectError, data, setData, input, toolError, setToolError, cancelled } = useWidget<StockPage>("stock-table");
  const [loading, setLoading] = useState(false);

  async function loadPage(page: number) {
    if (!app) return;
    setLoading(true);
    try {
      const args: Record<string, unknown> = { page };
      for (const key of FILTER_KEYS) if (input[key] !== undefined) args[key] = input[key];
      const result = (await app.callServerTool({ name: "list_stock", arguments: args })) as ToolResultLike;
      if (result.isError) {
        setToolError(resultText(result) || "Could not load that page.");
        return;
      }
      setToolError(null);
      setData(result.structuredContent as unknown as StockPage);
    } catch {
      setToolError("The page could not be loaded. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }

  if (connectError) return <p className="error">This widget could not connect to the chat app. The stock levels are in the text answer.</p>;
  if (cancelled) return <p className="muted">The request was cancelled.</p>;
  if (!data) return <p className="muted" aria-live="polite">{toolError ? <span className="error">{toolError}</span> : isConnected ? "Loading stock…" : "Connecting…"}</p>;

  const filters = FILTER_KEYS.filter((k) => k !== "page_size" && input[k] !== undefined && input[k] !== "all").map((k) => `${k}: ${String(input[k])}`);

  return (
    <section className="card" aria-label="Stock levels">
      <h1>Stock levels</h1>
      <p className="muted">
        {formatCount(data.total)} product(s) · <span className="status-low">{data.low} low</span> · <span className="status-out">{data.out} out</span>
        {filters.length ? ` · ${filters.join(" · ")}` : ""}
      </p>
      {toolError && <p className="error" role="alert">{toolError}</p>}
      {data.rows.length === 0 ? (
        <p className="muted">No products match.</p>
      ) : (
        <div className="scroll">
          <table>
            <caption className="sr-only">Products, lowest stock first</caption>
            <thead>
              <tr>
                <th scope="col">SKU</th>
                <th scope="col">Product</th>
                <th scope="col" className="num">On hand</th>
                <th scope="col" className="num">Reorder at</th>
                <th scope="col">Status</th>
                <th scope="col">Supplier</th>
                <th scope="col" className="num">Value</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.sku}>
                  <td>{r.sku}</td>
                  <td>{r.name}</td>
                  <td className="num">
                    {formatCount(r.on_hand)} {r.unit}
                  </td>
                  <td className="num">{formatCount(r.reorder_point)}</td>
                  <td className={`status-${r.status}`}>{STATUS_LABEL[r.status]}</td>
                  <td>{r.supplier}</td>
                  <td className="num">{formatMoney(r.stock_value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="toolbar">
        <button type="button" disabled={loading || data.page <= 1} onClick={() => loadPage(data.page - 1)}>
          Previous page
        </button>
        <button type="button" disabled={loading || !data.has_more} onClick={() => loadPage(data.page + 1)}>
          Next page
        </button>
        <span className="muted" aria-live="polite">{loading ? "Loading…" : `Page ${data.page}`}</span>
      </div>
    </section>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <StockTable />
  </StrictMode>,
);
