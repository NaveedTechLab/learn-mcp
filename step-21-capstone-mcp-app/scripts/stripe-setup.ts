// npm run stripe:setup         -> creates (or finds) the Pro and Team products and prices in
//                                 Stripe TEST mode, and writes their price ids into the plans
//                                 table on the dev branch
// npm run stripe:setup -- prod -> the same, writing the price ids on main (production); --staging for staging
//
// The Stripe key comes from STRIPE_SECRET_KEY in the git-ignored .env, which
// you paste there yourself. It is never printed. A live key (sk_live_) is
// refused: this bootcamp runs Stripe in test mode only.
//
// Safe to run again: each price has a fixed lookup_key, so a second run finds
// the price it made before instead of making another.
import { connectOwner, targetFromArgs, BRANCH } from "./owner-db.ts";

const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!key.startsWith("sk_test_") && !key.startsWith("rk_test_")) {
  console.error("STRIPE_SECRET_KEY in .env must be a Stripe TEST key (sk_test_... or rk_test_...). Nothing was done.");
  process.exit(1);
}

const PLANS = [
  { id: "pro", name: "Stockroom Inventory Pro", cents: 2900, lookup: "inventory_pro_monthly" },
  { id: "team", name: "Stockroom Inventory Team", cents: 9900, lookup: "inventory_team_monthly" },
] as const;

async function stripe<T>(method: "GET" | "POST", path: string, body?: Record<string, string>): Promise<T> {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    body: body ? new URLSearchParams(body) : undefined,
  });
  const json = (await res.json()) as T & { error?: { message?: string } };
  if (!res.ok) throw new Error(`Stripe ${method} ${path.split("?")[0]} failed (${res.status}): ${json.error?.message ?? "no details"}`);
  return json;
}

const target = targetFromArgs();
const ids: Record<string, string> = {};
for (const plan of PLANS) {
  const found = await stripe<{ data: Array<{ id: string }> }>("GET", `prices?lookup_keys[]=${plan.lookup}&active=true`);
  if (found.data[0]) {
    ids[plan.id] = found.data[0].id;
    console.log(`${plan.id}: found price ${found.data[0].id}`);
    continue;
  }
  const product = await stripe<{ id: string }>("POST", "products", { name: plan.name, "metadata[plan]": plan.id });
  const price = await stripe<{ id: string }>("POST", "prices", {
    product: product.id,
    currency: "usd",
    unit_amount: String(plan.cents),
    "recurring[interval]": "month",
    lookup_key: plan.lookup,
  });
  ids[plan.id] = price.id;
  console.log(`${plan.id}: created product ${product.id} and price ${price.id}`);
}

// Plans live in the SHARED database (neondb): billing is control-plane data.
const { client } = await connectOwner(target);
try {
  for (const [plan, priceId] of Object.entries(ids)) {
    await client.query("UPDATE plans SET stripe_price_id = $1 WHERE id = $2", [priceId, plan]);
  }
  console.log(`Wrote the price ids into plans on the ${BRANCH[target]} branch.`);
} finally {
  await client.end();
}
