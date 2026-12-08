import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";

// Creates Better Auth's tables in the test D1 database. Safe to run more than
// once: applied migrations are recorded and skipped.
await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
