// Reads the sample policy documents in policies/<set>/*.md. Node only (fs).
// Used by npm run embed, npm run eval:retrieval and vitest.config.ts (which
// hands them to the Worker tests as a binding, since tests can't read files).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export const POLICIES_DIR = path.join(import.meta.dirname, "..", "policies");

export interface PolicyFile {
  documentId: string;
  text: string;
}

export function policySetNames(): string[] {
  return readdirSync(POLICIES_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
}

export function readPolicySet(name: string): PolicyFile[] {
  if (!/^[a-z0-9-]+$/.test(name) || !policySetNames().includes(name)) {
    throw new Error(`No policy set named "${name}". Choose one of: ${policySetNames().join(", ")}.`);
  }
  const dir = path.join(POLICIES_DIR, name);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => ({ documentId: f, text: readFileSync(path.join(dir, f), "utf8") }));
}

export function readAllPolicySets(): Record<string, PolicyFile[]> {
  return Object.fromEntries(policySetNames().map((n) => [n, readPolicySet(n)]));
}
