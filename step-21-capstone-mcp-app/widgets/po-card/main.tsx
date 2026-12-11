// PoCard: the screen for get_purchase_order (and for the result of
// approve_purchase_order / receive_purchase_order called from it).
//
// Data in: one purchase order (supplier, status, lines, total, expected date)
// plus can_approve and can_receive, which the SERVER worked out from the
// caller's role and the order's status.
// Data out: "Approve" calls approve_purchase_order and "Mark received" calls
// receive_purchase_order through the host. The buttons are only a shortcut:
// the server checks the role (only managers approve), the status and the
// company again on every call, so hiding or showing a button decides nothing.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { formatCount, formatMoney } from "../shared/format";
import { resultText, type ToolResultLike, useWidget } from "../shared/useWidget";
import "../shared/styles.css";
import "../shared/components.css";

interface PoLine {
  sku: string;
  name: string;
  quantity: number;
  unit_cost: number;
  line_total: number;
}

interface PoDetail {
  po_no: string;
  supplier: string;
  status: "pending_approval" | "approved" | "received" | "cancelled";
  total: number;
  created_at: string;
  note: string;
  approved_at: string | null;
  received_at: string | null;
  cancelled_at: string | null;
  supplier_lead_time_days: number;
  expected_by: string | null;
  items: PoLine[];
  can_approve: boolean;
  can_receive: boolean;
  currency: string;
}

const STATUS = {
  pending_approval: { label: "Waiting for approval", className: "status-low" },
  approved: { label: "Approved", className: "status-ok" },
  received: { label: "Received", className: "status-ok" },
  cancelled: { label: "Cancelled", className: "status-out" },
} as const;

function PoCard() {
  const { app, isConnected, connectError, data, setData, toolError, setToolError, cancelled } = useWidget<PoDetail>("po-card");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  async function act(tool: "approve_purchase_order" | "receive_purchase_order", label: string) {
    if (!app || !data || busy) return;
    setBusy(true);
    setDone(null);
    try {
      const result = (await app.callServerTool({ name: tool, arguments: { po_no: data.po_no } })) as ToolResultLike;
      if (result.isError) {
        setToolError(resultText(result) || `${label} did not work.`);
        return;
      }
      setToolError(null);
      const po = result.structuredContent as unknown as PoDetail;
      setData(po);
      setDone(`${label}: ${po.po_no} is now ${STATUS[po.status].label.toLowerCase()}.`);
      // Tell the model what happened in the card, so a follow-up question has the answer.
      app.updateModelContext({ content: [{ type: "text", text: `In the purchase-order card the user pressed ${label} for ${po.po_no}; its status is now ${po.status}.` }] }).catch(() => {});
    } catch {
      setToolError("The request could not be sent. Check your connection; ask the assistant to show the order again before retrying.");
    } finally {
      setBusy(false);
    }
  }

  if (connectError) return <p className="error">This card could not connect to the chat app. The order is in the text answer.</p>;
  if (cancelled) return <p className="muted">The request was cancelled.</p>;
  if (!data) return <p className="muted" aria-live="polite">{toolError ? <span className="error">{toolError}</span> : isConnected ? "Loading the order…" : "Connecting…"}</p>;

  const status = STATUS[data.status];
  return (
    <section className="card" aria-label={`Purchase order ${data.po_no}`}>
      <h1>
        {data.po_no} · {data.supplier}
      </h1>
      <p>
        <span className={status.className}>{status.label}</span>
        <span className="muted">
          {" "}
          · created {data.created_at}
          {data.approved_at ? ` · approved ${data.approved_at}` : ""}
          {data.expected_by ? ` · expected by ${data.expected_by} (${data.supplier_lead_time_days}-day lead time)` : ""}
          {data.received_at ? ` · received ${data.received_at}` : ""}
          {data.cancelled_at ? ` · cancelled ${data.cancelled_at}` : ""}
        </span>
      </p>
      <div className="scroll">
        <table>
          <caption className="sr-only">Order lines</caption>
          <thead>
            <tr>
              <th scope="col">SKU</th>
              <th scope="col">Product</th>
              <th scope="col" className="num">Qty</th>
              <th scope="col" className="num">Unit cost</th>
              <th scope="col" className="num">Line total</th>
            </tr>
          </thead>
          <tbody>
            {data.items.map((l) => (
              <tr key={l.sku}>
                <td>{l.sku}</td>
                <td>{l.name}</td>
                <td className="num">{formatCount(l.quantity)}</td>
                <td className="num">{formatMoney(l.unit_cost)}</td>
                <td className="num">{formatMoney(l.line_total)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" colSpan={4}>
                Total ({data.currency})
              </th>
              <td className="num">
                <strong>{formatMoney(data.total)}</strong>
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
      {data.note && <p className="muted">Note: {data.note}</p>}
      {toolError && <p className="error" role="alert">{toolError}</p>}
      {done && <p className="success" aria-live="polite">{done}</p>}
      {(data.can_approve || data.can_receive) && (
        <div className="toolbar">
          {data.can_approve && (
            <button type="button" className="primary" disabled={busy} onClick={() => act("approve_purchase_order", "Approve")}>
              Approve
            </button>
          )}
          {data.can_receive && (
            <button type="button" className="primary" disabled={busy} onClick={() => act("receive_purchase_order", "Mark received")}>
              Mark received
            </button>
          )}
          {busy && <span className="muted">Working…</span>}
        </div>
      )}
    </section>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <PoCard />
  </StrictMode>,
);
