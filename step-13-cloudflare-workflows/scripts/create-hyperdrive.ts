// npm run hyperdrive:create
//
// Creates ONE Hyperdrive config per tenant database (book lesson 19.7) on the
// step-13 branch, as the connector role stockroom_app, with query caching
// OFF (a cache keyed on SQL text can't see app.tenant_id):
//   learn-mcp-step-13             -> neondb               (binding HYPERDRIVE)
//   learn-mcp-step-13-enterprise  -> stockroom_enterprise (binding HYPERDRIVE_ENTERPRISE)
//
// The connection string is built from .env and handed to wrangler; it is
// never printed (wrangler's output is masked). Copy each printed id into
// wrangler.jsonc. A config that already exists is reported, not changed.
import { spawnSync } from "node:child_process";
import { TENANT_DATABASES } from "../src/tenant-databases.ts";
import { ownerUrl } from "./owner-db.ts";

const password = process.env.CONNECTOR_PASSWORD_PROD;
if (!password || password === "replace-me") {
  console.error("CONNECTOR_PASSWORD_PROD is not set in .env.");
  process.exit(1);
}

for (const { binding, database, tier } of TENANT_DATABASES) {
  const name = tier === "shared" ? "learn-mcp-step-13" : "learn-mcp-step-13-enterprise";
  const url = ownerUrl("prod", database);
  url.username = "stockroom_app";
  url.password = password;
  url.search = "?sslmode=require";
  const secret = url.toString();
  const run = spawnSync("npx", ["wrangler", "hyperdrive", "create", name, `--connection-string=${secret}`, "--caching-disabled"], {
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  const mask = (s: string) => s.split(secret).join("postgresql://stockroom_app:*****@*****").split(password).join("*****");
  const output = mask(`${run.stdout ?? ""}${run.stderr ?? ""}`);
  const id = output.match(/"id":\s*"([0-9a-f]{32})"/)?.[1] ?? output.match(/\b([0-9a-f]{32})\b/)?.[1];
  console.log(`\n${name} (${binding} -> ${database}): exit ${run.status}`);
  console.log(id ? `  id: ${id}` : output.split("\n").filter((l) => l.trim()).slice(-8).map((l) => `  ${l}`).join("\n"));
}
