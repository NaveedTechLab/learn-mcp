// npm run neon:local-env
//
// Writes the local Hyperdrive connection strings for `npm run dev` into the
// git-ignored .env, one per tenant database:
//   CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE             (shared, neondb)
//   CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE  (dedicated)
// Each is stockroom_app (the connector role, CONNECTOR_PASSWORD_DEV) on the
// step-08-dev branch: the same host as OWNER_DEV_DATABASE_URL, another user
// and database. Nothing is printed except which lines were written.
import { readFileSync, writeFileSync } from "node:fs";
import { TENANT_DATABASES } from "../src/tenant-databases.ts";
import { ownerUrl } from "./owner-db.ts";

const password = process.env.CONNECTOR_PASSWORD_DEV;
if (!password || password === "replace-me") {
  console.error("CONNECTOR_PASSWORD_DEV is not set in .env.");
  process.exit(1);
}

let text = readFileSync(".env", "utf8");
for (const { binding, database } of TENANT_DATABASES) {
  const url = ownerUrl("dev", database);
  url.username = "stockroom_app";
  url.password = password;
  const name = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`;
  const line = `${name}=${url.toString()}`;
  const pattern = new RegExp(`^${name}=.*$`, "m");
  text = pattern.test(text) ? text.replace(pattern, () => line) : `${text.trimEnd()}\n${line}\n`;
  console.log(`wrote ${name} (stockroom_app on ${database}, step-08-dev)`);
}
writeFileSync(".env", text);
