import type { AnswerSheet, Letter } from "./answers.ts";
import { DOMAINS, DOMAIN_NUMBERS, type DomainNumber } from "./domains.ts";
import type { KeyEntry } from "./key.ts";

export type QuestionResult = KeyEntry & {
  status: "right" | "wrong" | "unanswered";
  given?: Letter;
};

/** Marks every question in the keys. A step with no answer line counts as all unanswered. */
export function scoreAll(keys: Map<number, KeyEntry[]>, sheet: AnswerSheet): QuestionResult[] {
  const results: QuestionResult[] = [];
  for (const [step, entries] of [...keys].sort(([a], [b]) => a - b)) {
    const mine = sheet.get(step);
    for (const entry of entries) {
      const given = mine?.get(entry.question);
      if (!given) results.push({ ...entry, status: "unanswered" });
      else results.push({ ...entry, given, status: given === entry.answer ? "right" : "wrong" });
    }
  }
  return results;
}

export type Tally = { questions: number; answered: number; right: number; percent: number | null };

// The percentage is over answered questions only: an unanswered question is
// not a wrong one, it is a gap the report names separately.
function tally(rs: QuestionResult[]): Tally {
  const answered = rs.filter((r) => r.status !== "unanswered").length;
  const right = rs.filter((r) => r.status === "right").length;
  return {
    questions: rs.length,
    answered,
    right,
    percent: answered === 0 ? null : Math.round((right / answered) * 100),
  };
}

export function byStep(results: QuestionResult[]) {
  const steps = [...new Set(results.map((r) => r.step))].sort((a, b) => a - b);
  return steps.map((step) => ({ step, ...tally(results.filter((r) => r.step === step)) }));
}

export function byDomain(results: QuestionResult[]) {
  return DOMAIN_NUMBERS.map((domain: DomainNumber) => ({
    domain,
    name: DOMAINS[domain].name,
    weight: DOMAINS[domain].weight,
    ...tally(results.filter((r) => r.domain === domain)),
  }));
}

export function byObjective(results: QuestionResult[]) {
  const objectives = [...new Set(results.map((r) => r.objective))].sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true }),
  );
  return objectives.map((objective) => {
    const rs = results.filter((r) => r.objective === objective);
    return { objective, name: rs[0]!.objectiveName, domain: rs[0]!.domain, ...tally(rs) };
  });
}

export function total(results: QuestionResult[]): Tally {
  return tally(results);
}
