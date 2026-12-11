// MyPlan: the screen for get_my_plan (step 20).
//
// Data in: the company's plan, this month's usage and limit, and every plan.
// Data out: NOTHING is bought here. For an owner or admin, the server sends an
// upgrade_url (a Stripe Checkout session it created and recorded for the
// company); the button asks the HOST to open it in the browser, outside the
// chat (app.openLink, standard MCP Apps). No card field, no checkout frame:
// payment happens only on Stripe's own page (book lesson 20.15).
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { formatCount } from "../shared/format";
import { Panel } from "../shared/components";
import { useWidget } from "../shared/useWidget";
import "../shared/styles.css";
import "./plan.css";

interface PlanInfo {
  id: string;
  name: string;
  price_usd_per_month: number;
  monthly_units: number;
}

interface MyPlan {
  plan: PlanInfo;
  status: string;
  period: string;
  used: number;
  limit: number;
  resets_at: string;
  units_rule: string;
  plans: PlanInfo[];
  can_upgrade: boolean;
  upgrade_url: string | null;
}

function MyPlanWidget() {
  const { app, isConnected, connectError, data, toolError, cancelled } = useWidget<MyPlan>("my-plan");
  const [linkNote, setLinkNote] = useState<string | null>(null);

  if (connectError) return <p className="error">This widget could not connect to the chat app. Your plan is in the text answer.</p>;
  if (cancelled) return <p className="muted">The request was cancelled.</p>;
  if (!data) return <p className="muted" aria-live="polite">{toolError ? <span className="error">{toolError}</span> : isConnected ? "Loading your plan…" : "Connecting…"}</p>;

  const share = data.limit > 0 ? Math.min(100, Math.round((100 * data.used) / data.limit)) : 0;
  const level = share >= 100 ? "full" : share >= 80 ? "high" : "ok";

  const openUpgrade = async () => {
    if (!app || !data.upgrade_url) return;
    try {
      // Only an https link on Stripe's checkout domain is ever opened.
      const url = new URL(data.upgrade_url);
      if (url.protocol !== "https:" || url.hostname !== "checkout.stripe.com") throw new Error("not a Stripe link");
      await app.openLink({ url: url.toString() });
      setLinkNote("Stripe's page opened in your browser. Your plan changes once Stripe confirms the payment; ask to see your plan again afterwards.");
    } catch {
      setLinkNote("The link could not be opened here. Use the link in the text answer instead.");
    }
  };

  return (
    <main className="plan">
      <Panel title={`${data.plan.name} plan`}>
        <p className="muted">
          {data.status === "active" ? "Active" : data.status === "past_due" ? "Payment overdue" : "Cancelled"} · usage month {data.period} · resets {data.resets_at.slice(0, 10)}
        </p>
        <div className="meter" role="meter" aria-valuemin={0} aria-valuemax={data.limit} aria-valuenow={data.used} aria-label="Usage units this month">
          <div className={`meter-fill ${level}`} style={{ width: `${share}%` }} />
        </div>
        <p>
          <strong>{formatCount(data.used)}</strong> of {formatCount(data.limit)} units used ({share}%){share >= 100 ? " · limit reached" : ""}
        </p>
        <p className="muted small">{data.units_rule}</p>
      </Panel>
      <Panel title="Plans">
        <ul className="plans">
          {data.plans.map((p) => (
            <li key={p.id} className={p.id === data.plan.id ? "current" : ""}>
              <span>{p.name}</span>
              <span>{p.price_usd_per_month === 0 ? "Free" : `$${p.price_usd_per_month}/month`}</span>
              <span>{formatCount(p.monthly_units)} units</span>
            </li>
          ))}
        </ul>
        {data.can_upgrade && data.upgrade_url ? (
          <button type="button" onClick={openUpgrade}>
            Upgrade on Stripe (opens outside the chat)
          </button>
        ) : null}
        {linkNote ? <p className="muted small">{linkNote}</p> : null}
      </Panel>
    </main>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <MyPlanWidget />
  </StrictMode>,
);
