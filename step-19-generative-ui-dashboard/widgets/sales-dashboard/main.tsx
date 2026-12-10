// SalesDashboard: the screen for show_sales_dashboard (step 19).
//
// Data in: the structuredContent of show_sales_dashboard, a period and 1 to 4
// panels the server already filled for the caller's company. The widget only
// draws them with the shared library; it never decides what data to show.
// Data out: the period buttons call show_sales_dashboard again through the
// host with the SAME panels. The call runs as the signed-in user, and the
// server takes the company from the token, never from the widget (lesson 20.4).
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { BarChart, type Bar, type Column, DataTable, type Kpi, KpiRow, Panel, StatusList, type StatusItem } from "../shared/components";
import { resultText, type ToolResultLike, useWidget } from "../shared/useWidget";
import "../shared/styles.css";

type PanelData =
  | { kind: string; type: "kpis"; title: string; items: Kpi[]; note: string | null }
  | { kind: string; type: "chart"; title: string; bars: Bar[]; format: "money" | "count" }
  | { kind: string; type: "table"; title: string; columns: Column[]; rows: Array<Record<string, unknown>>; more: number; empty: string }
  | { kind: string; type: "report"; title: string; items: StatusItem[]; empty: string };

interface Dashboard {
  title: string;
  period: { name: string; label: string; from: string | null; to: string | null };
  currency: string;
  panels: PanelData[];
}

const PERIOD_BUTTONS = [
  ["last_month", "Last month"],
  ["last_quarter", "Last quarter"],
  ["year_to_date", "This year"],
  ["last_12_months", "12 months"],
] as const;

function PanelView({ p }: { p: PanelData }) {
  switch (p.type) {
    case "kpis":
      return (
        <Panel title={p.title}>
          <KpiRow items={p.items} />
          {p.note && <p className="muted">{p.note}</p>}
        </Panel>
      );
    case "chart":
      return (
        <Panel title={p.title}>
          <BarChart bars={p.bars} format={p.format} label={p.title} />
        </Panel>
      );
    case "table":
      return (
        <Panel title={p.title}>
          <DataTable columns={p.columns} rows={p.rows} empty={p.empty} />
          {p.more > 0 && <p className="muted">and {p.more} more (ask to list them).</p>}
        </Panel>
      );
    case "report":
      return (
        <Panel title={p.title}>
          <StatusList items={p.items} empty={p.empty} />
        </Panel>
      );
  }
}

function SalesDashboard() {
  const { app, isConnected, connectError, data, setData, toolError, setToolError, cancelled } = useWidget<Dashboard>("sales-dashboard");
  const [loading, setLoading] = useState(false);

  async function switchPeriod(period: string) {
    if (!app || !data || period === data.period.name) return;
    setLoading(true);
    try {
      const panels = data.panels.map((p) => p.kind);
      const result = (await app.callServerTool({ name: "show_sales_dashboard", arguments: { period, panels } })) as ToolResultLike;
      if (result.isError) {
        setToolError(resultText(result) || "Could not load that period.");
        return;
      }
      setToolError(null);
      setData(result.structuredContent as unknown as Dashboard);
    } catch {
      setToolError("The period could not be loaded. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }

  if (connectError) return <p className="error">This widget could not connect to the chat app. The dashboard is in the text answer.</p>;
  if (cancelled) return <p className="muted">The request was cancelled.</p>;
  if (!data) return <p className="muted" aria-live="polite">{toolError ? <span className="error">{toolError}</span> : isConnected ? "Loading dashboard…" : "Connecting…"}</p>;

  const usesPeriod = data.panels.some((p) => ["kpis", "trend", "top_products", "top_customers", "orders"].includes(p.kind));
  return (
    <main aria-label={data.title}>
      <h1>
        {data.title}: {data.period.label}
      </h1>
      <p className="muted">
        {data.period.from ? `${data.period.from} to ${data.period.to}` : "All dates"} · amounts in {data.currency}
      </p>
      {usesPeriod && (
        <div className="toolbar" role="group" aria-label="Change the period">
          {PERIOD_BUTTONS.map(([name, label]) => (
            <button key={name} type="button" aria-pressed={data.period.name === name} disabled={loading} onClick={() => switchPeriod(name)}>
              {label}
            </button>
          ))}
          {loading && <span className="muted" aria-live="polite">Loading…</span>}
        </div>
      )}
      {toolError && <p className="error" role="alert">{toolError}</p>}
      <div className="panels">
        {data.panels.map((p) => (
          <PanelView key={p.kind} p={p} />
        ))}
      </div>
    </main>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <SalesDashboard />
  </StrictMode>,
);
