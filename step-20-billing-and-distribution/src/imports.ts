import { hasHiddenCharacters } from "./untrusted";
import { z } from "zod";
import type { TenantClient, TenantOptions } from "./db";
import { createOrder, OrderInputError } from "./orders";
import { type EnvelopeCheck, type TenantEnvelope } from "./tenant";

// ---------------------------------------------------------------------------
// Background order imports (step 12), with Cloudflare Queues.
//
//   bulk_import_orders (the PRODUCER, src/tools.ts)
//     checks the CSV's header and size, records one row in `imports`, splits
//     the rows into batches of 50 and sends each batch to the
//     learn-mcp-step-20-order-imports queue, then answers with the import id.
//   the queue() handler (the CONSUMER, src/index.ts -> handleImportBatch)
//     receives a few messages at a time, LATER, in another invocation of the
//     same Worker. For each message it re-checks the tenant envelope, then
//     writes the rows as orders through the tenant router.
//   the dead-letter queue's consumer (handleDeadLetters)
//     gets the messages that failed every retry and marks their rows failed,
//     so the import still finishes.
//
// Nothing here lives in memory between calls (book lesson 17.4): the import's
// state is in Neon, and the work itself is in the queue.
// ---------------------------------------------------------------------------

/** The CSV's first line, exactly (any letter case, any spaces around names). */
export const IMPORT_HEADER = ["customer", "product", "quantity", "order_date"] as const;
/** Rows per queue message. 50 rows stay far below the 128 KB message limit. */
export const IMPORT_BATCH_SIZE = 50;
/** At most 500 rows (10 messages) per import: the CSV travels through the model's context. */
export const MAX_IMPORT_ROWS = 500;
/** About 50,000 characters: a CSV much bigger would crowd the conversation. */
export const MAX_IMPORT_CHARS = 50_000;
/** Longest value in one CSV cell. */
export const MAX_CELL_CHARS = 200;
/** Same as a draft line (src/user-state.ts). */
export const MAX_IMPORT_QUANTITY = 10_000;

// ---------------------------------------------------------------------------
// The queue message. Everything the consumer needs, and nothing it must trust:
// the company and user come from the envelope (set from the verified token by
// the tool), and are re-checked against D1 before anything is written.
// ---------------------------------------------------------------------------

export const importMessageSchema = z.object({
  kind: z.literal("order_import_batch"),
  envelope: z.object({
    orgId: z.string().min(1).max(128),
    userId: z.string().min(1).max(128),
    requestId: z.string().min(1).max(128),
  }),
  importId: z.uuid(),
  // Step 20: when the import was queued (ms), so a plan cancelled after it stops it.
  startedAt: z.number().int().optional(),
  batch: z.number().int().min(1).max(10),
  rows: z
    .array(z.object({ row: z.number().int().min(2), values: z.array(z.string().max(MAX_CELL_CHARS + 1)).max(10) }))
    .min(1)
    .max(IMPORT_BATCH_SIZE),
});
export type ImportMessage = z.infer<typeof importMessageSchema>;

// ---------------------------------------------------------------------------
// Reading the CSV (in the tool, before anything is queued)
// ---------------------------------------------------------------------------

export class ImportInputError extends Error {}

/** One CSV record and the line it starts on (the header is line 1). */
export interface CsvRecord {
  line: number;
  values: string[];
}

/**
 * A small RFC 4180 reader: commas, "quoted, values", "" for a quote inside
 * quotes, CRLF or LF line ends. Empty lines are skipped but still counted,
 * so every record keeps the line number a spreadsheet would show.
 */
export function parseCsv(text: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let values: string[] = [];
  let cell = "";
  let quoted = false;
  let line = 1;
  let start = 1;
  let cellStarted = false;
  const endRecord = () => {
    values.push(cell);
    if (!(values.length === 1 && values[0].trim() === "")) records.push({ line: start, values });
    values = [];
    cell = "";
    cellStarted = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        if (c === "\n") line++;
        cell += c;
      }
    } else if (c === '"' && !cellStarted) {
      quoted = true;
      cellStarted = true;
    } else if (c === ",") {
      values.push(cell);
      cell = "";
      cellStarted = false;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRecord();
      line++;
      start = line;
    } else {
      cell += c;
      cellStarted = true;
    }
  }
  if (quoted) throw new ImportInputError(`A quoted value that starts on line ${start} is never closed. Check the quotes and send the CSV again. Nothing was imported.`);
  if (cell !== "" || values.length > 0) endRecord();
  return records;
}

export interface ImportPlan {
  totalRows: number;
  messages: ImportMessage[];
}

/**
 * Checks the whole CSV's shape (header, size) and splits its rows into queue
 * messages. It does NOT check each row's customer, product or date: the
 * consumer does that, so one bad line is reported instead of refusing the file.
 */
export function planImport(csv: string, envelope: TenantEnvelope, importId: string): ImportPlan {
  if (csv.length > MAX_IMPORT_CHARS) {
    throw new ImportInputError(`The CSV is ${csv.length.toLocaleString("en-US")} characters; at most ${MAX_IMPORT_CHARS.toLocaleString("en-US")} fit in one import. Split it into smaller files and import each one. Nothing was imported.`);
  }
  const records = parseCsv(csv.replace(/^﻿/, ""));
  const [header, ...rows] = records;
  const expected = IMPORT_HEADER.join(",");
  const got = header?.values.map((v) => v.trim().toLowerCase()) ?? [];
  if (got.join(",") !== expected) {
    throw new ImportInputError(`The first line must be exactly: ${expected} (got: ${got.join(",") || "nothing"}). One order line per row; dates as YYYY-MM-DD. Nothing was imported.`);
  }
  if (rows.length === 0) throw new ImportInputError("The CSV has a header but no rows. Nothing was imported.");
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new ImportInputError(`The CSV has ${rows.length} rows; at most ${MAX_IMPORT_ROWS} fit in one import. Split it and import each part. Nothing was imported.`);
  }
  const messages: ImportMessage[] = [];
  for (let i = 0; i < rows.length; i += IMPORT_BATCH_SIZE) {
    messages.push({
      kind: "order_import_batch",
      envelope,
      importId,
      batch: messages.length + 1,
      // Over-long cells are cut to one character past the limit: the consumer
      // reports them as too long, and the message stays small.
      rows: rows.slice(i, i + IMPORT_BATCH_SIZE).map((r) => ({ row: r.line, values: r.values.slice(0, 10).map((v) => v.slice(0, MAX_CELL_CHARS + 1)) })),
    });
  }
  return { totalRows: rows.length, messages };
}

export const START_IMPORT_SQL = `INSERT INTO imports (org_id, import_id, created_by, total_rows, total_batches)
VALUES ($1, $2::uuid, $3, $4, $5)`;

/** Records a new import, in the tool's transaction for the caller's company. */
export async function startImport(client: TenantClient, orgId: string, userId: string, importId: string, plan: ImportPlan): Promise<void> {
  await client.query(START_IMPORT_SQL, [orgId, importId, userId, plan.totalRows, plan.messages.length]);
}

// ---------------------------------------------------------------------------
// Checking one row (in the consumer)
// ---------------------------------------------------------------------------

export interface ImportedLine {
  customer: string;
  product: string;
  quantity: number;
  orderDate: string;
}

const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** A row's values as an order line, or the reason it can't be one. */
export function checkRow(values: string[], today: string): { ok: true; line: ImportedLine } | { ok: false; reason: string } {
  if (values.length !== IMPORT_HEADER.length) return { ok: false, reason: `Expected ${IMPORT_HEADER.length} values (${IMPORT_HEADER.join(", ")}), found ${values.length}.` };
  const [customer, product, quantity, orderDate] = values.map((v) => v.trim());
  if (values.some((v) => v.length > MAX_CELL_CHARS)) return { ok: false, reason: `A value is longer than ${MAX_CELL_CHARS} characters.` };
  // Step 16: a CSV cell is outsider text; hidden or control characters have no place in a name.
  if (values.some(hasHiddenCharacters)) return { ok: false, reason: "A value contains control or invisible characters." };
  if (!customer) return { ok: false, reason: "The customer is empty." };
  if (!product) return { ok: false, reason: "The product is empty." };
  if (!/^\d+$/.test(quantity) || Number(quantity) < 1 || Number(quantity) > MAX_IMPORT_QUANTITY) {
    return { ok: false, reason: `The quantity "${quantity.slice(0, 20)}" is not a whole number from 1 to ${MAX_IMPORT_QUANTITY}.` };
  }
  const real = DATE.test(orderDate) && new Date(`${orderDate}T00:00:00Z`).toISOString().startsWith(orderDate);
  if (!real) return { ok: false, reason: `The order date "${orderDate.slice(0, 20)}" is not a real date as YYYY-MM-DD.` };
  if (orderDate > today) return { ok: false, reason: `The order date ${orderDate} is in the future.` };
  if (orderDate < "2000-01-01") return { ok: false, reason: `The order date ${orderDate} is before 2000.` };
  return { ok: true, line: { customer, product, quantity: Number(quantity), orderDate } };
}

// ---------------------------------------------------------------------------
// The consumer
// ---------------------------------------------------------------------------

/** One company's transaction runner, chosen by the tenant router for the envelope's company. */
export type TenantDb = <T>(work: (client: TenantClient) => Promise<T>, options?: TenantOptions) => Promise<T>;

export interface ConsumerDeps {
  /** Re-checks the envelope against the user's CURRENT membership and role in D1. */
  recheck: (envelope: TenantEnvelope, startedAt?: number) => Promise<EnvelopeCheck>;
  /** The tenant router: the database of this company (shared or dedicated), as that company. */
  dbFor: (orgId: string) => Promise<TenantDb>;
  /** Today in UTC (a function so tests can fix it). */
  today?: () => string;
  log?: (envelope: TenantEnvelope, event: string, fields?: Record<string, string | number | boolean>) => void;
  /**
   * Step 15: after a batch wrote orders, send the company's new events (the
   * outbox) to the events queue. Optional: an event left unpublished is still
   * in the outbox, and the next publish sends it.
   */
  publishEvents?: (orgId: string) => Promise<void>;
}

/** What happened to one message: the queue handler turns it into ack or retry. */
export type BatchOutcome =
  | { kind: "written"; done: number; failed: number; skipped: number; finished: boolean }
  | { kind: "refused"; reason: string }
  | { kind: "already_closed"; status: string }
  | { kind: "not_found" };

// Serialises the batches of ONE import, so two copies of the same batch (at-
// least-once delivery) never check "is this row done?" at the same moment.
export const LOCK_IMPORT_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('import:' || $1 || ':' || $2, 0))`;

// The import, in THIS company, started by THIS user. Anything else (another
// company's import id, a forged envelope) reads as "not found".
export const FIND_IMPORT_SQL = `SELECT status, total_rows FROM imports
WHERE org_id = $1 AND import_id = $2::uuid AND created_by = $3
FOR UPDATE`;

export const DONE_ROWS_SQL = `SELECT row_no FROM import_rows WHERE org_id = $1 AND import_id = $2::uuid AND row_no = ANY ($3::int[])`;

export const RECORD_ROW_SQL = `INSERT INTO import_rows (org_id, import_id, row_no, status, order_no, reason)
VALUES ($1, $2::uuid, $3, $4, $5, $6)
ON CONFLICT (org_id, import_id, row_no) DO NOTHING`;

export const REFUSE_IMPORT_SQL = `UPDATE imports SET status = 'refused', refused_reason = $3, finished_at = now()
WHERE org_id = $1 AND import_id = $2::uuid AND status = 'queued'`;

// Every row has an outcome: the import is done.
export const FINISH_IMPORT_SQL = `UPDATE imports i SET status = 'done', finished_at = now()
WHERE i.org_id = $1 AND i.import_id = $2::uuid AND i.status = 'queued'
  AND (SELECT count(*) FROM import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id) >= i.total_rows
RETURNING import_id`;

/** Keeps a stored reason inside the column's 300 characters. */
const short = (reason: string) => (reason.length > 300 ? `${reason.slice(0, 297)}...` : reason);

/**
 * Opens the import for one message, in the company's transaction: takes the
 * import's lock and reads it. Returns null when it is not this company's and
 * this user's import.
 */
async function openImport(client: TenantClient, message: ImportMessage) {
  const { orgId, userId } = message.envelope;
  await client.query(LOCK_IMPORT_SQL, [orgId, message.importId]);
  return (await client.query<{ status: string; total_rows: number }>(FIND_IMPORT_SQL, [orgId, message.importId, userId])).rows[0] ?? null;
}

/**
 * Writes ONE message's rows. Safe to run twice for the same message: a row
 * that already has an outcome is skipped, and the order's unique import key
 * (migration 013) stops a second order even if that check were missed.
 *
 * Throws only for problems a retry can fix (the database or D1 is down); the
 * whole message then rolls back and is retried.
 */
export async function processImportMessage(message: ImportMessage, deps: ConsumerDeps): Promise<BatchOutcome> {
  const { envelope, importId } = message;
  const today = (deps.today ?? (() => new Date().toISOString().slice(0, 10)))();

  // 1. Authority at run time: is the person who started this import STILL an
  //    admin of this company? Read from D1 now, never from the message.
  //    Step 20: and is the company's plan still the one the import started on?
  const check = await deps.recheck(envelope, message.startedAt);

  // 2. The company's own database (shared or dedicated), as that company.
  const db = await deps.dbFor(envelope.orgId);
  return db(async (client) => {
    const found = await openImport(client, message);
    if (!found) return { kind: "not_found" } as const;
    if (found.status !== "queued") return { kind: "already_closed", status: found.status } as const;

    if (!check.ok) {
      // Stop the whole import: this batch and every later one write nothing.
      const reason = `Stopped before batch ${message.batch}: ${check.reason} Rows already written stay; no more were written.`;
      await client.query(REFUSE_IMPORT_SQL, [envelope.orgId, importId, short(reason)]);
      return { kind: "refused", reason } as const;
    }

    const already = new Set((await client.query<{ row_no: number }>(DONE_ROWS_SQL, [envelope.orgId, importId, message.rows.map((r) => r.row)])).rows.map((r) => r.row_no));
    let done = 0;
    let failed = 0;
    let skipped = 0;
    for (const { row, values } of message.rows) {
      if (already.has(row)) {
        skipped++;
        continue;
      }
      const checked = checkRow(values, today);
      if (!checked.ok) {
        await client.query(RECORD_ROW_SQL, [envelope.orgId, importId, row, "failed", null, short(checked.reason)]);
        failed++;
        continue;
      }
      // A savepoint per row: a row the database refuses rolls back alone,
      // not the rows before it in this batch.
      await client.query("SAVEPOINT import_row");
      try {
        const order = await createOrder(client, envelope.orgId, envelope.userId, {
          customer: checked.line.customer,
          items: [{ product: checked.line.product, quantity: checked.line.quantity }],
          orderDate: checked.line.orderDate,
          importKey: { importId, row },
          // Step 15: imported orders count toward the monthly target (and may
          // send sales.threshold_reached), but send no order.created each.
          events: { requestId: envelope.requestId, orderCreated: false },
        });
        await client.query(RECORD_ROW_SQL, [envelope.orgId, importId, row, "done", order.order_no, null]);
        await client.query("RELEASE SAVEPOINT import_row");
        done++;
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT import_row");
        // Only the row's own problem (unknown customer or product) fails the
        // row. Anything else (the database went away) fails the MESSAGE, so
        // the queue retries it.
        if (!(error instanceof OrderInputError)) throw error;
        await client.query(RECORD_ROW_SQL, [envelope.orgId, importId, row, "failed", null, short(error.reason)]);
        failed++;
      }
    }
    const finished = (await client.query(FINISH_IMPORT_SQL, [envelope.orgId, importId])).rows.length > 0;
    return { kind: "written", done, failed, skipped, finished } as const;
  });
}

/** Why a row from the dead-letter queue is marked failed. */
export const DEAD_LETTER_REASON = "Could not be processed after several tries (the database may have been unavailable). Import this row again.";

/**
 * A message that failed every retry: mark its rows that have no outcome yet as
 * failed, so the import finishes instead of waiting forever. The envelope is
 * re-checked here too, before anything is written.
 */
export async function processDeadLetter(message: ImportMessage, deps: ConsumerDeps): Promise<BatchOutcome> {
  const { envelope, importId } = message;
  const check = await deps.recheck(envelope, message.startedAt);
  const db = await deps.dbFor(envelope.orgId);
  return db(async (client) => {
    const found = await openImport(client, message);
    if (!found) return { kind: "not_found" } as const;
    if (found.status !== "queued") return { kind: "already_closed", status: found.status } as const;
    if (!check.ok) {
      const reason = `Stopped at batch ${message.batch}: ${check.reason} Rows already written stay; no more were written.`;
      await client.query(REFUSE_IMPORT_SQL, [envelope.orgId, importId, short(reason)]);
      return { kind: "refused", reason } as const;
    }
    let failed = 0;
    for (const { row } of message.rows) {
      const result = await client.query(RECORD_ROW_SQL, [envelope.orgId, importId, row, "failed", null, DEAD_LETTER_REASON]);
      failed += result.rowCount ?? 0;
    }
    const finished = (await client.query(FINISH_IMPORT_SQL, [envelope.orgId, importId])).rows.length > 0;
    return { kind: "written", done: 0, failed, skipped: message.rows.length - failed, finished } as const;
  });
}

// ---------------------------------------------------------------------------
// The queue handlers: turn each message's outcome into ack or retry.
// ---------------------------------------------------------------------------

/** How long to wait before retrying a message, growing with each attempt. */
export const retryDelaySeconds = (attempts: number) => Math.min(10 * 2 ** (attempts - 1), 120);
/** A not-found import is retried this many times (it may not be committed yet), then dropped. */
const NOT_FOUND_ATTEMPTS = 3;

/**
 * The consumer of the order-imports queue (and, with deadLetter: true, of its
 * dead-letter queue). Messages are handled one at a time and acked or retried
 * ONE BY ONE, so a failing message never makes the others run again.
 */
export async function handleImportBatch(batch: MessageBatch<unknown>, deps: ConsumerDeps, deadLetter = false): Promise<void> {
  const log = deps.log ?? (() => {});
  for (const message of batch.messages) {
    const parsed = importMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      // A malformed message will be just as malformed next time: drop it.
      console.error(JSON.stringify({ event: "import_message_invalid", queue: batch.queue, message_id: message.id }));
      message.ack();
      continue;
    }
    const body = parsed.data;
    try {
      const outcome = deadLetter ? await processDeadLetter(body, deps) : await processImportMessage(body, deps);
      if (outcome.kind === "not_found" && !deadLetter && message.attempts < NOT_FOUND_ATTEMPTS) {
        // The tool records the import before it sends, so this is rare; wait
        // in case its transaction had not committed yet.
        message.retry({ delaySeconds: 5 });
        continue;
      }
      log(body.envelope, deadLetter ? "import_dead_letter" : "import_batch", {
        import_id: body.importId,
        batch: body.batch,
        outcome: outcome.kind,
        ...(outcome.kind === "written" ? { done: outcome.done, failed: outcome.failed, skipped: outcome.skipped, finished: outcome.finished } : {}),
        attempts: message.attempts,
      });
      if (outcome.kind === "written" && outcome.done > 0 && deps.publishEvents) {
        // After the commit, and never a reason to retry the batch: its orders are saved.
        await deps.publishEvents(body.envelope.orgId).catch((error) => log(body.envelope, "events_publish_failed", { error: (error as Error).message.slice(0, 200) }));
      }
      message.ack();
    } catch (error) {
      // The database or D1 could not be reached (or something unexpected):
      // nothing of this message was kept, so retrying is safe. After
      // max_retries the queue moves it to the dead-letter queue.
      log(body.envelope, "import_batch_retry", { import_id: body.importId, batch: body.batch, attempts: message.attempts, error: (error as Error).message.slice(0, 200) });
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

// ---------------------------------------------------------------------------
// get_import_status
// ---------------------------------------------------------------------------

export interface ImportStatus {
  import_id: string;
  status: "queued" | "in_progress" | "done" | "refused";
  finished: boolean;
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  rows_waiting: number;
  refused_reason: string | null;
  started_at: string;
  finished_at: string | null;
  /** The first failed rows, by line number. */
  failures: Array<{ row: number; reason: string }>;
  /** All failures grouped by reason, most common first (at most 5 groups). */
  failure_summary: Array<{ reason: string; rows: number }>;
}

export const MAX_LISTED_FAILURES = 10;

export const IMPORT_STATUS_SQL = `SELECT i.import_id::text AS import_id, i.status, i.total_rows, i.refused_reason,
       to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
       to_char(i.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at,
       count(r.row_no) FILTER (WHERE r.status = 'done')::int AS rows_done,
       count(r.row_no) FILTER (WHERE r.status = 'failed')::int AS rows_failed
FROM imports i
  LEFT JOIN import_rows r ON r.org_id = i.org_id AND r.import_id = i.import_id
WHERE i.org_id = $1 AND i.created_by = $2 AND ($3::uuid IS NULL OR i.import_id = $3::uuid)
GROUP BY i.import_id, i.status, i.total_rows, i.refused_reason, i.created_at, i.finished_at
ORDER BY i.created_at DESC
LIMIT $4`;

export const IMPORT_FAILURES_SQL = `SELECT row_no AS row, reason FROM import_rows
WHERE org_id = $1 AND import_id = $2::uuid AND status = 'failed'
ORDER BY row_no LIMIT $3`;

export const IMPORT_FAILURE_GROUPS_SQL = `SELECT reason, count(*)::int AS rows FROM import_rows
WHERE org_id = $1 AND import_id = $2::uuid AND status = 'failed'
GROUP BY reason ORDER BY count(*) DESC, reason LIMIT 5`;

/**
 * The caller's own imports: one by id, or the latest few. Another company's
 * import, or another person's, reads as not found.
 */
export async function importStatus(client: TenantClient, orgId: string, userId: string, importId: string | null, limit = 5): Promise<ImportStatus[]> {
  const found = await client.query<Omit<ImportStatus, "status" | "finished" | "rows_waiting" | "failures" | "failure_summary"> & { status: "queued" | "done" | "refused" }>(
    IMPORT_STATUS_SQL,
    [orgId, userId, importId, importId ? 1 : limit],
  );
  const out: ImportStatus[] = [];
  for (const i of found.rows) {
    const failures = i.rows_failed ? (await client.query<{ row: number; reason: string }>(IMPORT_FAILURES_SQL, [orgId, i.import_id, MAX_LISTED_FAILURES])).rows : [];
    const groups = i.rows_failed ? (await client.query<{ reason: string; rows: number }>(IMPORT_FAILURE_GROUPS_SQL, [orgId, i.import_id])).rows : [];
    const processed = i.rows_done + i.rows_failed;
    out.push({
      ...i,
      status: i.status === "queued" && processed > 0 ? "in_progress" : i.status,
      finished: i.status !== "queued",
      rows_waiting: i.status === "queued" ? Math.max(i.total_rows - processed, 0) : 0,
      failures,
      failure_summary: groups,
    });
  }
  return out;
}
