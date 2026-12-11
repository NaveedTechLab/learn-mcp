// InventoryDashboard: the screen for show_inventory_dashboard.
//
// Data in: a title, the company's currency and 1 to 4 panels the MODEL chose
// from a fixed list (src/dashboard.ts) and the SERVER filled with this
// company's data. Each panel is either a row of key numbers or a table, and
// is drawn with the shared, approved components (../shared/components.tsx).
// The widget calls no tool: to see more, the user asks in the chat.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { type Column, DataTable, type Kpi, KpiRow, Panel } from "../shared/components";
import { useWidget } from "../shared/useWidget";
import "../shared/styles.css";

interface DashboardPanel {
  kind: string;
  title: string;
  view: "kpis" | "table";
  kpis?: Kpi[];
  columns?: Column[];
  rows?: Array<Record<string, string | number | null>>;
  empty: string;
}

interface Dashboard {
  title: string;
  currency: string;
  panels: DashboardPanel[];
}

function InventoryDashboard() {
  const { isConnected, connectError, data, toolError, cancelled } = useWidget<Dashboard>("inventory-dashboard");

  if (connectError) return <p className="error">This dashboard could not connect to the chat app. The answer is in the text.</p>;
  if (cancelled) return <p className="muted">The request was cancelled.</p>;
  if (!data) return <p className="muted" aria-live="polite">{toolError ? <span className="error">{toolError}</span> : isConnected ? "Building the dashboard…" : "Connecting…"}</p>;

  return (
    <main aria-label={data.title}>
      <h1>{data.title}</h1>
      <p className="muted">Live data · amounts in {data.currency}</p>
      <div className="panels">
        {data.panels.map((p) => (
          <Panel key={p.kind} title={p.title}>
            {p.view === "kpis" ? <KpiRow items={p.kpis ?? []} /> : <DataTable columns={p.columns ?? []} rows={p.rows ?? []} empty={p.empty} />}
          </Panel>
        ))}
      </div>
    </main>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <InventoryDashboard />
  </StrictMode>,
);
