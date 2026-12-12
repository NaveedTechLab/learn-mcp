import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseAnswerFile } from "../src/answers.ts";
import { parseAnswerKey } from "../src/key.ts";
import { scoreAll, byDomain, byObjective } from "../src/score.ts";
import { buildReport } from "../src/report.ts";

const fixture = (path: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${path}`, import.meta.url)), "utf8");

const key = parseAnswerKey(fixture("step-99-fixture/README.md"), 99);
const answers = parseAnswerFile(fixture("answers.md"));
const results = scoreAll(new Map([[99, key]]), answers);

describe("parseAnswerKey", () => {
  it("reads every answer from the Answers section only", () => {
    expect(key).toHaveLength(3);
    expect(key[0]).toMatchObject({
      question: 1,
      answer: "B",
      domain: 8,
      objective: "8.1",
      objectiveName: "Tool Design and Response Shaping",
      lessonTitle: "17.2 A lesson",
      lessonUrl: "https://agentfactory.panaversity.org/building-ai-workers/a/b/",
    });
  });

  it("refuses a README without an Answers section", () => {
    expect(() => parseAnswerKey("# Step 98\n\nNo answers here.", 98)).toThrow(/step 98.*### Answers/i);
  });
});

describe("parseAnswerFile", () => {
  it("reads answer lines and ignores other text", () => {
    expect([...answers.keys()]).toEqual([99]);
    expect(answers.get(99)?.get(1)).toBe("B");
    expect(answers.get(99)?.get(3)).toBeUndefined();
  });

  it("rejects a letter outside A to D, naming the line", () => {
    expect(() => parseAnswerFile("intro\n05: 1 B, 2 E")).toThrow(/line 2.*A to D/);
  });

  it("rejects a question number outside 1 to 10, naming the line", () => {
    expect(() => parseAnswerFile("05: 1 B, 11 C")).toThrow(/line 1.*1 to 10/);
  });

  it("rejects a pair it can't read, naming the line", () => {
    expect(() => parseAnswerFile("05: 1B, 2 C")).toThrow(/line 1.*"1B"/);
  });

  it("rejects a question answered twice, and a step listed twice", () => {
    expect(() => parseAnswerFile("05: 1 B, 1 C")).toThrow(/line 1.*question 1 twice/);
    expect(() => parseAnswerFile("05: 1 B\n05: 2 C")).toThrow(/line 2.*step 05 twice/);
  });
});

describe("scoring", () => {
  it("marks a right answer, a wrong one and an unanswered one", () => {
    expect(results.map((r) => [r.question, r.status, r.given ?? null])).toEqual([
      [1, "right", "B"],
      [2, "wrong", "C"],
      [3, "unanswered", null],
    ]);
  });

  it("counts only answered questions in a domain's percentage", () => {
    const d8 = byDomain(results).find((d) => d.domain === 8);
    expect(d8).toMatchObject({ questions: 2, answered: 1, right: 1, percent: 100, weight: 10 });
    const d7 = byDomain(results).find((d) => d.domain === 7);
    expect(d7).toMatchObject({ questions: 1, answered: 1, right: 0, percent: 0, weight: 8 });
    const d1 = byDomain(results).find((d) => d.domain === 1);
    expect(d1).toMatchObject({ questions: 0, answered: 0, percent: null });
  });

  it("groups results by objective", () => {
    expect(byObjective(results).map((o) => [o.objective, o.answered, o.right])).toEqual([
      ["7.2", 1, 0],
      ["8.1", 1, 1],
      ["8.2", 0, 0],
    ]);
  });
});

describe("report", () => {
  const report = buildReport(results, { generatedOn: "2026-12-12", stepsWithoutLine: [1] });

  it("lists a missed question by step, number, objective and book link, never its text", () => {
    expect(report).toContain(
      "| 99 | 2 | 7.2 Deterministic Guardrails and Least Privilege | [16.9 Another lesson](https://agentfactory.panaversity.org/building-ai-workers/c/d/) |",
    );
    expect(report).not.toContain("looks like a question");
  });

  it("names the steps that have no answer line yet", () => {
    expect(report).toMatch(/No answer line yet: 01/);
  });
});
