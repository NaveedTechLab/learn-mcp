// npm run check:environments   (CI runs it before the tests)
//
// Step 18: staging and production must share NOTHING (TEST-PLAN.md section 5).
// Steps 19 and 20 keep production only (the Free plan's Hyperdrive and Neon branch
// limits leave no room for a staging copy), so it checks the OTHER boundary
// that matters now: this step shares no resource with the PREVIOUS step,
// which must stay live while it is graded (AGENTS.md "Copying a step").
// If env.staging is ever added back, the step 18 check runs again too.
import { existsSync, readFileSync } from "node:fs";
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

const previousPath = path.join(import.meta.dirname, "..", "..", "step-19-generative-ui-dashboard", "wrangler.jsonc");
if (existsSync(previousPath)) {
  const previous = parseJsonc(readFileSync(previousPath, "utf8"));
  const used = new Set([...resources(previous).values(), ...(previous.env?.staging ? resources(previous.env.staging).values() : [])]);
  for (const [key, value] of production) if (used.has(value)) fail(`${key} uses ${value}, which step 19 also uses`);
  console.log(`check-environments: compared with step 19's wrangler.jsonc.`);
} else fail("step-19-generative-ui-dashboard/wrangler.jsonc was not found, so the check could not run.");

if (stagingConfig) {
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
console.log(`check-environments: OK, production shares none of its ${production.size} resources with step 19${stagingConfig ? " or with staging" : ""}.`);
