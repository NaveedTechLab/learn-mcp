// SalesChart: the screen for get_sales_summary.
//
// Data in: the structuredContent of get_sales_summary (totals, plus one row
// per month, product or customer: at most 25 rows for products and
// customers, so the payload stays small).
// Data out: the "By month / product / customer" buttons call
// get_sales_summary again through the host (app.callServerTool) with the same
// date range. The server re-checks the caller's company on every call.
//
// The bars are plain HTML (no chart library, so the bundle stays small), each
// with its value written next to it, and a "Show as table" switch for screen
// readers and for copying numbers.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { formatCount, formatMoney } from "../shared/format";
import { resultText, type ToolResultLike, useWidget } from "../shared/useWidget";
import "../shared/styles.css";
import "./chart.css";

type GroupBy = "month" | "product" | "customer";

interface Summary {
  group_by: GroupBy;
  from: string | null;
  to: string | null;
  totals: { orders: number; revenue: number; average_order_value: number };
  groups: Array<Record<string, string | number | null>>;
}

const GROUP_LABEL: Record<GroupBy, string> = { month: "By month", product: "By product", customer: "By customer" };

/** The label of one row: its month, product or customer (with city). */
function rowLabel(groupBy: GroupBy, row: Summary["groups"][number]): string {
  if (groupBy === "customer") return row.city ? `${row.customer} (${row.city})` : String(row.customer ?? "");
  return String(row[groupBy] ?? "");
}

function SalesChart() {
  const { app, isConnected, connectError, data, setData, input, toolError, setToolError, cancelled } = useWidget<Summary>("sales-chart");
  const [loading, setLoading] = useState(false);
  const [asTable, setAsTable] = useState(false);

  async function switchTo(groupBy: GroupBy) {
    if (!app || !data || groupBy === data.group_by) return;
    setLoading(true);
    try {
      const args: Record<string, unknown> = { group_by: groupBy };
      if (data.from) args.from = data.from;
      if (data.to) args.to = data.to;
      if (input.limit !== undefined) args.limit = input.limit;
      const result = (await app.callServerTool({ name: "get_sales_summary", arguments: args })) as ToolResultLike;
      if (result.isError) {
        setToolError(resultText(result) || "Could not load that view.");
        return;
      }
      setToolError(null);
      setData(result.structuredContent as unknown as Summary);
    } catch {
      setToolError("The view could not be loaded. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }

  if (connectError) return <p className="error">This widget could not connect to the chat app. The sales summary is in the text answer.</p>;
  if (cancelled) return <p className="muted">The request was cancelled.</p>;
  if (!data) return <p className="muted" aria-live="polite">{toolError ? <span className="error">{toolError}</span> : isConnected ? "Loading sales…" : "Connecting…"}</p>;

  const max = Math.max(1, ...data.groups.map((g) => Number(g.revenue ?? 0)));
  const range = `${data.from ?? "the start"} to ${data.to ?? "today"}`;

  return (
    <section className="card" aria-label="Sales summary">
      <h1>Sales, {range}</h1>
      <p className="muted">
        {formatCount(data.totals.orders)} order(s) · revenue {formatMoney(data.totals.revenue)} · average order {formatMoney(data.totals.average_order_value)}
      </p>
      <div className="toolbar" role="group" aria-label="Group the totals">
        {(Object.keys(GROUP_LABEL) as GroupBy[]).map((g) => (
          <button key={g} type="button" aria-pressed={data.group_by === g} disabled={loading} onClick={() => switchTo(g)}>
            {GROUP_LABEL[g]}
          </button>
        ))}
        <label className="muted">
          <input type="checkbox" checked={asTable} onChange={(e) => setAsTable(e.target.checked)} /> Show as table
        </label>
        {loading && <span className="muted" aria-live="polite">Loading…</span>}
      </div>
      {toolError && <p className="error" role="alert">{toolError}</p>}
      {data.groups.length === 0 ? (
        <p className="muted">No sales in this range.</p>
      ) : asTable ? (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">{data.group_by}</th>
                <th scope="col" className="num">{data.group_by === "product" ? "Units" : "Orders"}</th>
                <th scope="col" className="num">Revenue</th>
              </tr>
            </thead>
            <tbody>
              {data.groups.map((g, i) => (
                <tr key={i}>
                  <td>{rowLabel(data.group_by, g)}</td>
                  <td className="num">{formatCount(Number(data.group_by === "product" ? g.units : g.orders) || 0)}</td>
                  <td className="num">{formatMoney(Number(g.revenue ?? 0))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <ul className="bars" aria-label={`Revenue ${GROUP_LABEL[data.group_by].toLowerCase()}`}>
          {data.groups.map((g, i) => {
            const revenue = Number(g.revenue ?? 0);
            return (
              <li key={i}>
                <span className="bar-label" title={rowLabel(data.group_by, g)}>{rowLabel(data.group_by, g)}</span>
                <span className="bar-track" aria-hidden="true">
                  <span className="bar" style={{ width: `${(100 * revenue) / max}%` }} />
                </span>
                <span className="bar-value">{formatMoney(revenue)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
