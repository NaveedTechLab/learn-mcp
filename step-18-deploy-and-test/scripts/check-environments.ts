// npm run check:environments   (CI runs it before the tests)
//
// Step 18: staging and production must share NOTHING (TEST-PLAN.md section 5,
// RELEASE.md "Environments"). Wrangler does not inherit bindings into an
// environment, so a copy-paste slip could point staging at production's D1,
// KV, queue, Workflow, Hyperdrive or rate-limit namespace. This reads
// wrangler.jsonc and fails if any resource id or name appears in both, or if
// staging is missing a binding production has.
import { readFileSync } from "node:fs";
import path from "node:path";

type Config = Record<string, unknown> & { env?: Record<string, Record<string, unknown>> };

// JSONC: drop // comments (not inside strings) and trailing commas.
function parseJsonc(text: string): Config {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i];
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")) as Config;
}

/** Every resource a Worker binds, as "kind:binding" -> the id or name it points at. */
function resources(c: Record<string, unknown>): Map<string, string> {
  const m = new Map<string, string>();
  const list = <T>(v: unknown) => (Array.isArray(v) ? (v as T[]) : []);
  m.set("worker", String(c.name));
  m.set("var:BETTER_AUTH_URL", String((c.vars as Record<string, string> | undefined)?.BETTER_AUTH_URL));
  for (const d of list<{ binding: string; database_id: string }>(c.d1_databases)) m.set(`d1:${d.binding}`, d.database_id);
  for (const k of list<{ binding: string; id: string }>(c.kv_namespaces)) m.set(`kv:${k.binding}`, k.id);
  for (const h of list<{ binding: string; id: string }>(c.hyperdrive)) m.set(`hyperdrive:${h.binding}`, h.id);
  for (const w of list<{ binding: string; name: string }>(c.workflows)) m.set(`workflow:${w.binding}`, w.name);
  for (const r of list<{ name: string; namespace_id: string }>(c.ratelimits)) m.set(`ratelimit:${r.name}`, r.namespace_id);
  const q = (c.queues ?? {}) as { producers?: { binding: string; queue: string }[]; consumers?: { queue: string; dead_letter_queue?: string }[] };
  for (const p of q.producers ?? []) m.set(`queue:${p.binding}`, p.queue);
  for (const [i, k] of (q.consumers ?? []).entries()) {
    m.set(`consumer:${i}`, k.queue);
    if (k.dead_letter_queue) m.set(`dlq:${i}`, k.dead_letter_queue);
  }
  return m;
}

const config = parseJsonc(readFileSync(path.join(import.meta.dirname, "..", "wrangler.jsonc"), "utf8"));
const production = resources(config);
const stagingConfig = config.env?.staging;
let failures = 0;
const fail = (msg: string) => {
  console.error(`FAIL  ${msg}`);
  failures++;
};

if (!stagingConfig) fail('wrangler.jsonc has no "env.staging".');
else {
  const staging = resources(stagingConfig);
  const prodValues = new Set(production.values());
  for (const [key, value] of staging) if (prodValues.has(value)) fail(`staging ${key} uses ${value}, which production also uses`);
  for (const key of production.keys()) if (!staging.has(key)) fail(`staging has no ${key} (bindings are not inherited: list it under env.staging)`);
  const dos = (c: Record<string, unknown>) => JSON.stringify((c.durable_objects as { bindings?: unknown[] } | undefined)?.bindings ?? []);
  if (dos(config) !== dos(stagingConfig)) fail("staging's Durable Object bindings differ from production's");
}

if (failures) {
  console.error(`check-environments: ${failures} problem(s).`);
  process.exit(1);
}
console.log(`check-environments: OK, staging and production share none of their ${production.size} resources.`);
