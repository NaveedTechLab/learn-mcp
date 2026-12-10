// TaskStatus: the screen for generate_sales_report (step 14).
//
// Data in: { run } — one report run as get_report_status shows it (status,
// stage, pages read of pages to read, and once saved a short summary).
//   - In a client with MCP tasks, the host follows the task itself
//     (tasks/get) and hands this widget the task's final result: the
//     finished run.
//   - In a client without tasks, the tool answers at once with the run still
//     working, and this widget follows it: it calls get_report_status
//     through the host (app.callServerTool) every few seconds and moves the
//     bar from the run's REAL stages (pages read), never a fake timer.
// Data out: a Cancel button that calls cancel_sales_report through the host
// while the run is unfinished. The server re-checks the caller on every call.
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { formatCount, formatMoney } from "../shared/format";
import { resultText, type ToolResultLike, useWidget } from "../shared/useWidget";
import "../shared/styles.css";
import "./task.css";

interface Run {
  run_id: string;
  period: { from: string; to: string; months: number };
  status: string;
  finished: boolean;
  stage: string;
  progress: string;
  pages_read: number;
  pages_total: number | null;
  error: string | null;
  refused_reason: string | null;
  cancelled_reason: string | null;
  next_step: string;
  summary: {
    orders: number;
    revenue: number;
    average_order_value: number;
    best_month: string | null;
    months: Array<{ month: string; orders: number; revenue: number }>;
    top_products: Array<{ product: string; units: number; revenue: number }>;
    top_customers: Array<{ customer: string; orders: number; revenue: number }>;
  } | null;
}

interface Data {
  run?: Run | null;
  runs?: Run[];
  needs_confirmation?: boolean;
}

const POLL_MS = 3000;
const STATUS_LABEL: Record<string, string> = {
  running: "Working",
  awaiting_confirmation: "Waiting for your confirmation",
  awaiting_approval: "Ready (waiting for an admin to publish)",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  cancelled: "Cancelled",
  failed: "Failed",
};

/** How far along, 0 to 100, from the run's real stages. */
function percent(run: Run): number {
  if (run.finished || run.status === "awaiting_approval") return 100;
  if (!run.pages_total) return run.stage === "queued" ? 2 : 8;
  // Counting is the first 10%; reading pages the next 85%; adding up the rest.
  return Math.min(95, 10 + Math.round((85 * run.pages_read) / run.pages_total));
}

function TaskStatus() {
  const { app, isConnected, connectError, data, toolError, setToolError, cancelled } = useWidget<Data>("task-status");
  const [run, setRun] = useState<Run | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setRun(data?.run ?? data?.runs?.[0] ?? null);
  }, [data]);

  // Follow an unfinished run through get_report_status (clients without tasks).
  const unfinished = !!run && !run.finished && run.status !== "awaiting_approval";
  useEffect(() => {
    if (!app || !run || !unfinished) return;
    const timer = setTimeout(async () => {
      try {
        const result = (await app.callServerTool({ name: "get_report_status", arguments: { run_id: run.run_id } })) as ToolResultLike;
        if (result.isError) return setToolError(resultText(result) || "Could not check the report.");
        const next = (result.structuredContent as Data | undefined)?.runs?.[0];
        if (next) setRun(next);
      } catch {
        setToolError("The report could not be checked just now. It keeps running; check again later.");
      }
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [app, run, unfinished, setToolError]);

  async function cancel() {
    if (!app || !run) return;
    setBusy(true);
    try {
      const result = (await app.callServerTool({ name: "cancel_sales_report", arguments: { run_id: run.run_id } })) as ToolResultLike;
      if (result.isError) setToolError(resultText(result) || "Could not cancel.");
      else setRun({ ...run, status: "cancelled", finished: true, stage: "cancelled", cancelled_reason: "Cancelled by the person who started it." });
    } catch {
      setToolError("The report could not be cancelled just now. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (connectError) return <p className="error">This widget could not connect to the chat app. The report's status is in the text answer.</p>;
  if (cancelled) return <p className="muted">The request was cancelled.</p>;
  if (data?.needs_confirmation) return <p className="muted">This report is longer than 12 months. Confirm in the chat to build it.</p>;
  if (!run) return <p className="muted" aria-live="polite">{toolError ? <span className="error">{toolError}</span> : isConnected ? "Starting the report…" : "Connecting…"}</p>;

  const s = run.summary;
  const pct = percent(run);
  return (
    <section className="card" aria-label="Sales report task">
      <h1>
        Sales report, {run.period.from} to {run.period.to}
      </h1>
      <p>
        <span className="status">{STATUS_LABEL[run.status] ?? run.status}</span> <span className="muted">· {run.progress}</span>
      </p>
      <div className="progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="Report progress">
        <div className="progress-bar" style={{ width: `${pct}%` }} />
      </div>
      <p className="muted" aria-live="polite">
        {run.pages_total ? `${run.pages_read} of ${run.pages_total} page(s) of orders read` : "Counting orders…"}
      </p>
      {unfinished && (
        <div className="toolbar">
          <button type="button" disabled={busy} onClick={cancel}>
            Cancel report
          </button>
        </div>
      )}
      {toolError && <p className="error" role="alert">{toolError}</p>}
      {run.error && <p className="error">{run.error}</p>}
      {run.refused_reason && <p className="error">Refused: {run.refused_reason}</p>}
      {run.cancelled_reason && <p className="muted">Cancelled: {run.cancelled_reason}</p>}
      {s && (
        <>
          <div className="grid">
            <div className="stat"><span className="muted">Orders</span><b>{formatCount(s.orders)}</b></div>
            <div className="stat"><span className="muted">Revenue</span><b>{formatMoney(s.revenue)}</b></div>
            <div className="stat"><span className="muted">Average order</span><b>{formatMoney(s.average_order_value)}</b></div>
            <div className="stat"><span className="muted">Best month</span><b>{s.best_month ?? "–"}</b></div>
          </div>
          <table>
            <thead>
              <tr><th scope="col">Top products</th><th scope="col" className="num">Units</th><th scope="col" className="num">Revenue</th></tr>
            </thead>
            <tbody>
              {s.top_products.map((p) => (
                <tr key={p.product}><td>{p.product}</td><td className="num">{formatCount(p.units)}</td><td className="num">{formatMoney(p.revenue)}</td></tr>
              ))}
            </tbody>
          </table>
          <table>
            <thead>
              <tr><th scope="col">Top customers</th><th scope="col" className="num">Orders</th><th scope="col" className="num">Revenue</th></tr>
            </thead>
            <tbody>
              {s.top_customers.map((c) => (
                <tr key={c.customer}><td>{c.customer}</td><td className="num">{formatCount(c.orders)}</td><td className="num">{formatMoney(c.revenue)}</td></tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <p className="muted">{run.next_step}</p>
    </section>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
