// OrderForm: the screen for open_order_form.
//
// Data in: the structuredContent of open_order_form (this company's customer
// and product names with list prices, at most 50 of each).
// Data out: "Record order" calls create_order through the host
// (app.callServerTool). The server does all the checking again: the
// customer and products must exist IN THE CALLER'S COMPANY, prices come from
// its catalog (the form cannot set a price), and the order is saved in one
// transaction. The form only collects choices.
//
// Each click creates a NEW order, so the button is disabled while a call is
// running and after success, to stop a double order.
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { formatMoney } from "../shared/format";
import { resultText, type ToolResultLike, useWidget } from "../shared/useWidget";
import "../shared/styles.css";
import "./form.css";

interface FormOptions {
  customers: Array<{ name: string; city: string }>;
  products: Array<{ name: string; list_price: number }>;
}

interface CreatedOrder {
  order_no: string;
  order_date: string;
  customer: string;
  total: number;
}

interface Line {
  product: string;
  quantity: number;
}

const MAX_LINES = 20; // create_order's own limit

function OrderForm() {
  const { app, isConnected, connectError, data, input, toolError, cancelled } = useWidget<FormOptions>("order-form");
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

  if (connectError) return <p className="error">This form could not connect to the chat app. Ask the assistant to record the order instead.</p>;
  if (cancelled) return <p className="muted">The request was cancelled.</p>;
  if (!data) return <p className="muted" aria-live="polite">{toolError ? <span className="error">{toolError}</span> : isConnected ? "Loading the form…" : "Connecting…"}</p>;

  // The model may suggest a customer (open_order_form's optional argument).
  const suggested = typeof input.customer === "string" ? input.customer : "";
  const chosenCustomer = customer || (data.customers.some((c) => c.name === suggested) ? suggested : "");

  const price = (name: string) => data.products.find((p) => p.name === name)?.list_price ?? 0;
  const estimate = lines.reduce((n, l) => n + price(l.product) * l.quantity, 0);
  const chosen = lines.filter((l) => l.product);
  const duplicate = new Set(chosen.map((l) => l.product)).size !== chosen.length;
  const ready = Boolean(chosenCustomer) && chosen.length > 0 && chosen.length === lines.length && !duplicate && lines.every((l) => l.quantity >= 1);

  const setLine = (i: number, change: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...change } : l)));

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!app || !ready || saving || created) return;
    setSaving(true);
    setError(null);
    try {
      const result = (await app.callServerTool({ name: "create_order", arguments: { customer: chosenCustomer, items: lines } })) as ToolResultLike;
      if (result.isError) {
        setError(resultText(result) || "The order was not recorded.");
        return;
      }
      const order = result.structuredContent as unknown as CreatedOrder;
      setCreated(order);
      // Tell the model what happened in the widget, so a follow-up question
      // ("what did I just order?") has the answer. Standard MCP Apps call;
      // a host that does not support it simply ignores it.
      app.updateModelContext({ content: [{ type: "text", text: `The user recorded order ${order.order_no} for ${order.customer} in the order form, total ${order.total}.` }] }).catch(() => {});
    } catch {
      setError("The order could not be sent. Check your connection; if you are not sure it was recorded, ask the assistant to list today's orders before trying again.");
    } finally {
      setSaving(false);
    }
  }

  if (created) {
    return (
      <section className="card" aria-live="polite">
        <h1 className="success">Order {created.order_no} recorded</h1>
        <p>
          {created.customer} · {created.order_date} · total {formatMoney(created.total)}
        </p>
        <p className="muted">Prices were taken from your catalog when the order was saved.</p>
      </section>
    );
  }

  return (
    <form className="card" onSubmit={submit} aria-label="New order">
      <h1>New order</h1>
      {data.customers.length === 0 || data.products.length === 0 ? (
        <p className="muted">Your company has no customers or products yet, so an order can't be recorded.</p>
      ) : (
        <>
          <label className="field">
            <span>Customer</span>
            <select value={chosenCustomer} onChange={(e) => setCustomer(e.target.value)} required>
              <option value="">Choose a customer…</option>
              {data.customers.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name} ({c.city})
                </option>
              ))}
            </select>
          </label>

          <fieldset className="lines">
            <legend>Products</legend>
            {lines.map((line, i) => (
              <div className="line" key={i}>
                <select aria-label={`Product ${i + 1}`} value={line.product} onChange={(e) => setLine(i, { product: e.target.value })} required>
                  <option value="">Choose a product…</option>
                  {data.products.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name} ({formatMoney(p.list_price)})
                    </option>
                  ))}
                </select>
                <input
                  aria-label={`Quantity ${i + 1}`}
                  type="number"
                  min={1}
                  max={10000}
                  value={line.quantity}
                  onChange={(e) => setLine(i, { quantity: Math.max(1, Math.min(10000, Math.floor(Number(e.target.value) || 1))) })}
                />
                <button type="button" aria-label={`Remove product ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>
                  ✕
                </button>
              </div>
            ))}
            <button type="button" disabled={lines.length >= MAX_LINES} onClick={() => setLines((ls) => [...ls, { product: "", quantity: 1 }])}>
              Add a product
            </button>
          </fieldset>

          {duplicate && <p className="error">Each product may appear once; add the quantities together instead.</p>}
          <p className="muted">Estimated total {formatMoney(estimate)}. The saved price comes from the catalog.</p>
          {error && <p className="error" role="alert">{error}</p>}
          <div className="toolbar">
            <button type="submit" className="primary" disabled={!ready || saving}>
              {saving ? "Recording…" : "Record order"}
            </button>
          </div>
        </>
      )}
    </form>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
