// Scoring for the retrieval question set (book lesson 19.16). Pure functions,
// no I/O, so the Node eval script and the Worker tests score the same way.
//
// Two numbers, and CI fails if either drops below evals/baseline.json:
//   found_in_top3  of the questions the policies answer, how many returned
//                  the expected document AND line among their (up to three)
//                  passages. A right document with a wrong line is a miss: a
//                  citation must point at the rule that answers.
//   abstention     of the questions the policies do NOT answer, how many
//                  abstained instead of offering the closest wrong rule.
// A third number is reported, not gated: false_abstentions, answerable
// questions that abstained (the price of a threshold set too high).

export interface Citation {
  document: string;
  line: number;
}

export interface EvalQuestion {
  id: string;
  company: string;
  question: string;
  expect: Citation | "abstain";
}

export interface EvalSet {
  companies: Record<string, { policy_set: string }>;
  questions: EvalQuestion[];
}

export interface QuestionResult {
  id: string;
  abstained: boolean;
  passages: Citation[];
}

export interface Score {
  found_in_top3: number;
  answerable: number;
  abstention: number;
  off_topic: number;
  false_abstentions: number;
  misses: string[];
}

export function scoreRun(questions: EvalQuestion[], results: QuestionResult[]): Score {
  const byId = new Map(results.map((r) => [r.id, r]));
  const score: Score = { found_in_top3: 0, answerable: 0, abstention: 0, off_topic: 0, false_abstentions: 0, misses: [] };
  for (const q of questions) {
    const r = byId.get(q.id);
    if (!r) throw new Error(`No result for question ${q.id}.`);
    if (q.expect === "abstain") {
      score.off_topic++;
      if (r.abstained) score.abstention++;
      else score.misses.push(`${q.id}: should abstain, cited ${r.passages.map((p) => `${p.document}:${p.line}`).join(", ")}`);
      continue;
    }
    const expected = q.expect;
    score.answerable++;
    if (r.abstained) score.false_abstentions++;
    if (r.passages.slice(0, 3).some((p) => p.document === expected.document && p.line === expected.line)) score.found_in_top3++;
    else score.misses.push(`${q.id}: expected ${expected.document}:${expected.line}, got ${r.abstained ? "abstain" : r.passages.map((p) => `${p.document}:${p.line}`).join(", ")}`);
  }
  return score;
}

export interface Baseline {
  found_in_top3: number;
  abstention: number;
}

/** The reasons a run is worse than its baseline; empty means it passes. */
export function compareWithBaseline(score: Score, baseline: Baseline): string[] {
  const problems: string[] = [];
  if (score.found_in_top3 < baseline.found_in_top3) problems.push(`found-in-top-three dropped from ${baseline.found_in_top3} to ${score.found_in_top3} of ${score.answerable}`);
  if (score.abstention < baseline.abstention) problems.push(`correct abstentions dropped from ${baseline.abstention} to ${score.abstention} of ${score.off_topic}`);
  return problems;
}
