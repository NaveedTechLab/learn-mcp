// npm run check:environments   (CI runs it before the tests)
//
// Two boundaries, both checked:
//   1. staging and production share NOTHING (D1, KV, Hyperdrive, rate-limit
//      namespaces, Worker name, URL), and staging lists every binding
//      production has (bindings are not inherited by an env);
//   2. the capstone shares no resource with step 20, which must stay live
//      while it is graded (it also lives in another Cloudflare account).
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

const previousPath = path.join(import.meta.dirname, "..", "..", "step-20-billing-and-distribution", "wrangler.jsonc");
if (existsSync(previousPath)) {
  const previous = parseJsonc(readFileSync(previousPath, "utf8"));
  const used = new Set([...resources(previous).values(), ...(previous.env?.staging ? resources(previous.env.staging).values() : [])]);
  for (const [key, value] of [...production, ...(stagingConfig ? resources(stagingConfig) : new Map<string, string>())]) if (used.has(value)) fail(`${key} uses ${value}, which step 20 also uses`);
  console.log(`check-environments: compared with step 20's wrangler.jsonc.`);
} else fail("step-20-billing-and-distribution/wrangler.jsonc was not found, so the check could not run.");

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
console.log(`check-environments: OK, production shares none of its ${production.size} resources with step 20${stagingConfig ? " or with staging" : ""}.`);
