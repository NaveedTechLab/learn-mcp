// Used ONLY by Better Auth's CLI to write the D1 schema:
//
//   npm run auth:generate   (npx auth generate --config auth.cli.ts --output migrations/0001_better_auth.sql)
//
// The CLI runs in Node and can't reach D1 (or import "cloudflare:workers"), so
// this file builds the SAME plugin list as the Worker (src/auth-options.ts)
// with stand-in values. Nothing here runs in the Worker, and the secret below
// is a placeholder, never used to sign anything.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { buildAuthOptions } from "./src/auth-options";

export const auth = betterAuth(
  buildAuthOptions({
    // An empty in-memory SQLite database (same dialect as D1), so the CLI
    // writes the full CREATE TABLE script.
    database: new DatabaseSync(":memory:"),
    baseURL: "http://localhost:8787",
    secret: "cli-only-placeholder-secret-not-used-at-runtime",
    fetchClientMetadataResource: () => {
      throw new Error("The CLI never fetches client metadata.");
    },
    onUserCreated: async () => {},
    listMemberships: async () => [],
  }),
);
