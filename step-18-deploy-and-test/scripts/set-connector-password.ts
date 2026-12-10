// npm run neon:connector         -> sets stockroom_app's password on the step-18-dev branch
// npm run neon:connector -- prod -> the same on the step-18 branch (the one Hyperdrive uses)
// npm run neon:connector -- staging -> the same on the step-18-staging branch
//
// Migration 006 creates the role without a password (that file is in git).
// The password comes from CONNECTOR_PASSWORD_DEV / CONNECTOR_PASSWORD_PROD in
// the git-ignored .env, and is never printed. Neon role passwords are per
// branch, so run this once for each branch.
//
// It also prints the role's attributes, so you can see it has no BYPASSRLS.
import { BRANCH, CONNECTOR_VARIABLE, connectOwner, targetFromArgs } from "./owner-db.ts";

const target = targetFromArgs();
const variable = CONNECTOR_VARIABLE[target];
const password = process.env[variable];
if (!password || password === "replace-me" || password.length < 24) {
  console.error(`${variable} is not set in .env (24 or more characters). See .env.example.`);
  process.exit(1);
}

const { client } = await connectOwner(target);
try {
  // ALTER ROLE cannot take a $1 parameter, so the value is quoted with pg's
  // own escapeLiteral. Postgres stores only a SCRAM hash of it.
  await client.query(`ALTER ROLE stockroom_app WITH PASSWORD ${client.escapeLiteral(password)}`);
  const { rows } = await client.query<{ rolname: string; rolcanlogin: boolean; rolbypassrls: boolean; rolsuper: boolean }>(
    "SELECT rolname, rolcanlogin, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'stockroom_app'",
  );
  console.log(`Password set for stockroom_app on ${BRANCH[target]}.`, rows[0]);
  if (rows[0]?.rolbypassrls || rows[0]?.rolsuper) {
    console.error("WARNING: stockroom_app can bypass row-level security. It must not. Do not deploy.");
    process.exitCode = 1;
  }
} catch (error) {
  console.error((error as Error).message.includes("does not exist") ? "stockroom_app does not exist yet. Run the migrations first." : (error as Error).message);
  process.exitCode = 1;
} finally {
  await client.end();
}
