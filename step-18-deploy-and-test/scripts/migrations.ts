// A small migration runner for Neon (any Postgres). It runs in Node, from
// this project, never inside the Worker.
//
// How it works:
//   - db/migrations/ holds numbered SQL files: 001_..., 002_..., in order.
//   - public.schema_migrations records each file that has run, with a
//     checksum of its contents.
//   - Each new file runs inside its own transaction: either all of it
//     applies and is recorded, or none of it does.
//   - A file that already ran is never run again. If its contents changed
//     since, the runner stops: never edit an applied migration, add a new one.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";

export const MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "db", "migrations");

const FILE_PATTERN = /^\d{3}_[a-z0-9_]+\.sql$/;

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export async function runMigrations(client: pg.Client, dir: string = MIGRATIONS_DIR, log: (line: string) => void = () => {}): Promise<MigrationResult> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      filename   text        PRIMARY KEY,
      checksum   text        NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

  const files = (await readdir(dir)).filter((f) => FILE_PATTERN.test(f)).sort();
  const done = new Map<string, string>();
  for (const row of (await client.query<{ filename: string; checksum: string }>("SELECT filename, checksum FROM public.schema_migrations")).rows) {
    done.set(row.filename, row.checksum);
  }

  const result: MigrationResult = { applied: [], skipped: [] };
  for (const file of files) {
    const sql = await readFile(path.join(dir, file), "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");
    const previous = done.get(file);
    if (previous) {
      if (previous !== checksum) {
        throw new Error(`${file} was changed after it was applied. Put the change in a new numbered migration instead.`);
      }
      result.skipped.push(file);
      continue;
    }
    log(`applying ${file} ...`);
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)", [file, checksum]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw new Error(`${file} failed and was rolled back: ${(error as Error).message}`);
    }
    result.applied.push(file);
  }
  return result;
}
