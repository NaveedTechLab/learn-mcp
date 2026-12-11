// npm run billing:set-limit -- <plan> <units>          -> on the dev branch
// npm run billing:set-limit -- <plan> <units> --prod   -> on main, which production uses (--staging for staging)
//
// Changes a plan's monthly usage units. Used for the step 20 demo: lower the
// Free plan to a few units, reach the limit in Claude and ChatGPT, upgrade,
// then put it back (Free is 100 units). Every company on that plan gets the
// new limit on its next call.
import { connectOwner, targetFromArgs, BRANCH } from "./owner-db.ts";

const [plan, unitsText] = process.argv.slice(2).filter((a) => !a.startsWith("-") && a !== "prod");
const units = Number(unitsText);
if (!["free", "pro", "team"].includes(plan ?? "") || !Number.isInteger(units) || units < 1 || units > 1_000_000) {
  console.error("Usage: npm run billing:set-limit -- <free|pro|team> <units> [--prod]");
  process.exit(1);
}

const target = targetFromArgs();
const { client } = await connectOwner(target);
try {
  const { rowCount } = await client.query("UPDATE plans SET monthly_units = $1 WHERE id = $2", [units, plan]);
  console.log(rowCount ? `The ${plan} plan now allows ${units} units a month on the ${BRANCH[target]} branch.` : `No plan ${plan} (run the migrations first).`);
} finally {
  await client.end();
}
