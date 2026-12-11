// ReorderForm: the screen for open_reorder_form.
//
// Data in: low and out-of-stock products not already on order, grouped by
// supplier, with a suggested quantity each, plus the company's currency and
// approval threshold.
// Data out: "Create purchase order" calls create_purchase_order through the
// host for ONE supplier with the quantities the user chose. The server checks
// everything again: the supplier and SKUs must exist IN THE CALLER'S COMPANY,
// costs come from the catalog (the form can't set a price), and the order is
// saved in one transaction. The form only collects choices.
//
// Each click creates a NEW order, so a supplier's button is disabled while its
// call runs and after it succeeds, to stop a double order.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { formatCount, formatMoney } from "../shared/format";
import { resultText, type ToolResultLike, useWidget } from "../shared/useWidget";
import "../shared/styles.css";
import "../shared/components.css";

interface Suggestion {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  reorder_point: number;
  on_order: number;
  suggested_qty: number;
  unit_cost: number;
}

interface SupplierGroup {
  supplier: string;
  lead_time_days: number;
  items: Suggestion[];
}

interface FormData {
  suppliers: SupplierGroup[];
  currency: string;
  po_approval_threshold: number;
}

interface Created {
  po_no: string;
  status: string;
  total: number;
}

function ReorderForm() {
  const { app, isConnected, connectError, data, toolError, cancelled } = useWidget<FormData>("reorder-form");
  // Quantities the user changed, keyed "supplier|sku". Unchanged ones use the suggestion.
  const [qty, setQty] = useState<Record<string, number>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<Record<string, Created>>({});

  if (connectError) return <p className="error">This form could not connect to the chat app. Ask the assistant to create the purchase order instead.</p>;
  if (cancelled) return <p className="muted">The request was cancelled.</p>;
  if (!data) return <p className="muted" aria-live="polite">{toolError ? <span className="error">{toolError}</span> : isConnected ? "Loading the reorder form…" : "Connecting…"}</p>;

  const key = (supplier: string, sku: string) => `${supplier}|${sku}`;
  const quantityOf = (g: SupplierGroup, i: Suggestion) => qty[key(g.supplier, i.sku)] ?? i.suggested_qty;

  async function order(g: SupplierGroup) {
    if (!app || saving || created[g.supplier]) return;
    const items = g.items.map((i) => ({ sku: i.sku, quantity: quantityOf(g, i) })).filter((i) => i.quantity > 0);
    if (items.length === 0) {
      setErrors((e) => ({ ...e, [g.supplier]: "Set a quantity above 0 for at least one product." }));
      return;
    }
    setSaving(g.supplier);
    setErrors((e) => ({ ...e, [g.supplier]: "" }));
    try {
      const result = (await app.callServerTool({ name: "create_purchase_order", arguments: { supplier: g.supplier, items, note: "Created from the reorder form" } })) as ToolResultLike;
      if (result.isError) {
        setErrors((e) => ({ ...e, [g.supplier]: resultText(result) || "The purchase order was not created." }));
        return;
      }
      const po = result.structuredContent as unknown as Created;
      setCreated((c) => ({ ...c, [g.supplier]: po }));
      app.updateModelContext({ content: [{ type: "text", text: `In the reorder form the user created ${po.po_no} for ${g.supplier}, total ${po.total}, status ${po.status}.` }] }).catch(() => {});
    } catch {
      setErrors((e) => ({ ...e, [g.supplier]: "The order could not be sent. If you are not sure it was created, ask the assistant to list open purchase orders before trying again." }));
    } finally {
      setSaving(null);
    }
  }

  if (data.suppliers.length === 0) {
    return (
      <section className="card">
        <h1>Reorder</h1>
        <p className="muted">Nothing needs reordering: every product is above its reorder point or already on order.</p>
      </section>
    );
  }

  return (
    <section className="card" aria-label="Reorder form">
      <h1>Reorder low stock</h1>
      <p className="muted">
        Orders of {formatMoney(data.po_approval_threshold)} {data.currency} or more wait for a manager's approval. Costs come from your catalog.
      </p>
      {data.suppliers.map((g) => {
        const total = g.items.reduce((n, i) => n + quantityOf(g, i) * i.unit_cost, 0);
        const done = created[g.supplier];
        return (
          <fieldset key={g.supplier} className="lines">
            <legend>
              {g.supplier} <span className="muted">· lead time {g.lead_time_days} days</span>
            </legend>
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Product</th>
                    <th scope="col" className="num">On hand</th>
                    <th scope="col" className="num">On order</th>
                    <th scope="col" className="num">Order</th>
                  </tr>
                </thead>
                <tbody>
                  {g.items.map((i) => (
                    <tr key={i.sku}>
                      <td>
                        {i.name} <span className="muted">{i.sku}</span>
                      </td>
                      <td className={`num ${i.on_hand <= 0 ? "status-out" : "status-low"}`}>{formatCount(i.on_hand)}</td>
                      <td className="num">{formatCount(i.on_order)}</td>
                      <td className="num">
                        <input
                          aria-label={`Quantity of ${i.name}`}
                          type="number"
                          min={0}
                          max={10000}
                          style={{ width: "7ch" }}
                          disabled={Boolean(done)}
                          value={quantityOf(g, i)}
                          onChange={(e) => setQty((q) => ({ ...q, [key(g.supplier, i.sku)]: Math.max(0, Math.min(10000, Math.floor(Number(e.target.value) || 0))) }))}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {errors[g.supplier] && <p className="error" role="alert">{errors[g.supplier]}</p>}
            {done ? (
              <p className="success" aria-live="polite">
                Created {done.po_no} · {formatMoney(done.total)} {data.currency} · {done.status.replace("_", " ")}
              </p>
            ) : (
              <div className="toolbar">
                <button type="button" className="primary" disabled={saving !== null} onClick={() => order(g)}>
                  {saving === g.supplier ? "Creating…" : "Create purchase order"}
                </button>
                <span className="muted">
                  Estimated {formatMoney(total)} {data.currency}
                </span>
              </div>
            )}
          </fieldset>
        );
      })}
    </section>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <ReorderForm />
  </StrictMode>,
);
