import { z } from "zod";
import type { DomainNumber } from "./domains.ts";

// One answer from a step README's "### Answers" section, validated so a typo in
// a README shows up as a clear error instead of a wrong score.
const KeyEntry = z.object({
  step: z.number().int().min(1).max(99),
  question: z.number().int().min(1).max(10),
  answer: z.enum(["A", "B", "C", "D"]),
  domain: z.number().int().min(1).max(8).transform((d) => d as DomainNumber),
  objective: z.string().regex(/^[1-8]\.[1-9]$/),
  objectiveName: z.string().min(1),
  lessonTitle: z.string().min(1),
  lessonUrl: z.url(),
});
export type KeyEntry = z.infer<typeof KeyEntry>;

// "**3. A.** ... *Domain 8, Tools and MCP (8.2 MCP Server Development and Integration). Read:* [17.1 Title](https://...)"
const ANSWER_START = /^\*\*(\d+)\. ([A-D])\.\*\*/;
const DOMAIN = /Domain (\d), [^(]*\((\d\.\d) ([^)]+)\)/;
const LESSON = /Read:\*\s*\[([^\]]+)\]\(([^)\s]+)\)/;

export function parseAnswerKey(readme: string, step: number): KeyEntry[] {
  const start = readme.indexOf("### Answers");
  if (start === -1) throw new Error(`step ${step}: README has no "### Answers" section`);

  const entries: KeyEntry[] = [];
  for (const line of readme.slice(start).split(/\r?\n/)) {
    const head = ANSWER_START.exec(line);
    if (!head) continue;
    const domain = DOMAIN.exec(line);
    const lesson = LESSON.exec(line);
    const parsed = KeyEntry.safeParse({
      step,
      question: Number(head[1]),
      answer: head[2],
      domain: domain ? Number(domain[1]) : undefined,
      objective: domain?.[2],
      objectiveName: domain?.[3],
      lessonTitle: lesson?.[1],
      lessonUrl: lesson?.[2],
    });
    if (!parsed.success) {
      throw new Error(
        `step ${step}, answer ${head[1]}: can't read its domain, objective or book link (${parsed.error.issues
          .map((i) => i.path.join("."))
          .join(", ")})`,
      );
    }
    entries.push(parsed.data);
  }

  if (entries.length === 0) throw new Error(`step ${step}: no answers found under "### Answers"`);
  return entries;
}
