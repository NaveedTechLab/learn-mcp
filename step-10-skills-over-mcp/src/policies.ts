// ---------------------------------------------------------------------------
// Splitting a policy document into PASSAGES: one passage per numbered rule,
// each with the line it is on (book lesson 19.13).
//
// Why one rule per passage: a rule is the unit a person checks and cites
// ("returns.md line 5"). A passage that mixes three rules would come back for
// a question about any one of them, and the citation would point at all three.
//
// A document is plain Markdown:
//   # Returns policy            <- line 1: the title
//                               <- blank lines and other text are kept in the
//   1. Unopened items may ...      document (line numbers stay true) but are
//   2. Opened items may ...        not passages
//
// No Cloudflare imports, so the Node scripts (embed, eval) use the same split
// as the Worker's add_policy_document tool.
// ---------------------------------------------------------------------------

export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_RULES = 60;
export const MAX_RULE_CHARS = 1_000;
export const DOCUMENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}\.md$/;

export interface Passage {
  /** The line number in the document, counted from 1. */
  line: number;
  /** The rule's text, without its number. */
  content: string;
}

export interface SplitDocument {
  documentId: string;
  title: string;
  lineCount: number;
  passages: Passage[];
}

/** A document that can't be stored, with a message the model (or the person) can act on. */
export class PolicyDocumentError extends Error {}

const RULE = /^\s*(\d{1,3})[.)]\s+(.+?)\s*$/;

export function splitDocument(documentId: string, text: string): SplitDocument {
  if (!DOCUMENT_ID_PATTERN.test(documentId)) {
    throw new PolicyDocumentError(`"${documentId}" is not a valid document name. Use lowercase letters, digits and dashes ending in .md, for example returns.md.`);
  }
  if (text.length > MAX_DOCUMENT_CHARS) {
    throw new PolicyDocumentError(`The document is ${text.length} characters; the limit is ${MAX_DOCUMENT_CHARS}. Split it into smaller documents (for example one per topic). Nothing was stored.`);
  }
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  // The title is the first non-empty line, unless that line is already a rule
  // (a document pasted without a title): then it comes from the name,
  // "delivery-terms.md" -> "Delivery terms". Found when testing in the Inspector.
  const titleLine = lines.find((l) => l.trim().length > 0) ?? "";
  const fromName = documentId.replace(/\.md$/, "").replace(/-/g, " ");
  const title = RULE.test(titleLine)
    ? fromName.charAt(0).toUpperCase() + fromName.slice(1)
    : titleLine.replace(/^#+\s*/, "").trim().slice(0, 200) || documentId;

  const passages: Passage[] = [];
  lines.forEach((raw, i) => {
    const match = RULE.exec(raw);
    if (!match) return;
    const content = match[2];
    if (content.length > MAX_RULE_CHARS) {
      throw new PolicyDocumentError(`The rule on line ${i + 1} is ${content.length} characters; the limit is ${MAX_RULE_CHARS}. Split it into shorter rules. Nothing was stored.`);
    }
    passages.push({ line: i + 1, content });
  });
  if (passages.length === 0) {
    throw new PolicyDocumentError("The document has no numbered rules. Write each rule on its own line, starting with its number, like \"1. Unopened items may be returned within 30 days.\" Nothing was stored.");
  }
  if (passages.length > MAX_RULES) {
    throw new PolicyDocumentError(`The document has ${passages.length} rules; the limit is ${MAX_RULES}. Split it into smaller documents. Nothing was stored.`);
  }
  return { documentId, title, lineCount: lines.length, passages };
}

/**
 * The text that is EMBEDDED for a passage: the document's title, then the
 * rule. The title gives a short rule its topic ("within 30 days" means
 * nothing without "Returns policy"). What is STORED and cited is the rule alone.
 */
export function passageEmbeddingText(title: string, passage: Passage): string {
  return `${title}: ${passage.content}`;
}
