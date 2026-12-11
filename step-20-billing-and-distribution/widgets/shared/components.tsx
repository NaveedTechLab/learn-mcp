// Step 19: the shared widget library. Small, approved parts with consistent
// props and the host's theme (styles.css + components.css). The dashboard
// composes them from the panels the server sends; the sales chart and the
// orders table use the same BarChart and DataTable.
//
// Every value is rendered as React TEXT, never as HTML, so a product or
// customer name holding page code shows as plain characters (book lesson 20.7).
import type { ReactNode } from "react";
import { formatCount, formatMoney } from "./format";
import "./components.css";

export type ValueFormat = "money" | "count" | "text";

export function formatValue(value: unknown, format: ValueFormat): string {
  if (value === null || value === undefined) return "";
  if (format === "money") return formatMoney(Number(value));
  if (format === "count") return formatCount(Number(value));
  return String(value);
}

/** A titled card that holds one part of a screen. */
export function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="card panel" aria-label={title}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

export interface Kpi {
  label: string;
  value: number;
  format: "money" | "count";
  previous: number | null;
  change_percent: number | null;
}

/** One headline number, with its change against the period before (or the target). */
export function KpiCard({ kpi }: { kpi: Kpi }) {
  const change = kpi.change_percent;
  return (
    <div className="kpi">
      <div className="kpi-label">{kpi.label}</div>
      <div className="kpi-value">{formatValue(kpi.value, kpi.format)}</div>
      {change !== null && (
        <div className={change >= 0 ? "up" : "down"}>
          {change >= 0 ? "▲" : "▼"} {Math.abs(change)}%{kpi.previous !== null ? ` (was ${formatValue(kpi.previous, kpi.format)})` : ""}
        </div>
      )}
    </div>
  );
}

export function KpiRow({ items }: { items: Kpi[] }) {
  return (
    <div className="kpis">
      {items.map((k) => (
        <KpiCard key={k.label} kpi={k} />
      ))}
    </div>
  );
}

export interface Bar {
  label: string;
  value: number;
  detail: string | null;
}

/** Horizontal bars in plain HTML (no chart library), each value written beside it. */
export function BarChart({ bars, format, label }: { bars: Bar[]; format: "money" | "count"; label: string }) {
  if (bars.length === 0) return <p className="muted">No sales in this range.</p>;
  const max = Math.max(1, ...bars.map((b) => b.value));
  return (
    <ul className="bars" aria-label={label}>
      {bars.map((b, i) => (
        <li key={i}>
          <span className="bar-label" title={b.detail ? `${b.label}: ${b.detail}` : b.label}>{b.label}</span>
          <span className="bar-track" aria-hidden="true">
            <span className="bar" style={{ width: `${(100 * b.value) / max}%` }} />
          </span>
          <span className="bar-value">{formatValue(b.value, format)}</span>
        </li>
      ))}
    </ul>
  );
}

export interface Column {
  key: string;
  label: string;
  format: ValueFormat;
}

/** A plain table; number columns are right-aligned. */
export function DataTable({ columns, rows, empty }: { columns: Column[]; rows: Array<Record<string, unknown>>; empty: string }) {
  if (rows.length === 0) return <p className="muted">{empty}</p>;
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} scope="col" className={c.format === "text" ? undefined : "num"}>{c.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {columns.map((c) => (
                <td key={c.key} className={c.format === "text" ? undefined : "num"}>{formatValue(r[c.key], c.format)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface StatusItem {
  heading: string;
  status: string;
  lines: string[];
}

/** A short list of background jobs (imports, report runs) with their status. */
export function StatusList({ items, empty }: { items: StatusItem[]; empty: string }) {
  if (items.length === 0) return <p className="muted">{empty}</p>;
  return (
    <ul className="status-list">
      {items.map((it, i) => (
        <li key={i}>
          <strong>{it.heading}</strong>
          <span className="badge">{it.status.replace(/_/g, " ")}</span>
          {it.lines.map((l, j) => (
            <div key={j} className="muted">{l}</div>
          ))}
        </li>
      ))}
    </ul>
  );
}
