import { DurableObject } from "cloudflare:workers";
import { setOwn, type Json, type ListRunsQuery, type RunId, type RunIndexRow, type RunStatus } from "@buffaflow/core";
import type { Env } from "./env.ts";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

interface Cursor {
  f: number; // 1 for a failed run when failedFirst, else 0
  s: number; // startedAt
  r: RunId;
}

/**
 * The run index for one scope: a Durable Object can't be listed, so every run writes its row here after each append.
 * Also holds what is per scope rather than per run: start keys and "every run" state.
 */
export class IndexObject extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        run TEXT PRIMARY KEY,
        workflow TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        rev INTEGER NOT NULL,
        row TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS runs_started ON runs (started_at DESC, run DESC);
      CREATE INDEX IF NOT EXISTS runs_workflow ON runs (workflow, started_at DESC, run DESC);
      CREATE TABLE IF NOT EXISTS start_keys (key TEXT PRIMARY KEY, run TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS shared_state (
        workflow TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (workflow, field)
      );
    `);
  }

  /**
   * Write a run's row. `rev` grows with every row a run writes: an older row arriving late (a retry) is dropped.
   * Returns whether it was kept.
   */
  putRow(row: RunIndexRow, rev: number): boolean {
    const old = this.sql
      .exec<{ rev: number; workflow: string; started_at: number }>("SELECT rev, workflow, started_at FROM runs WHERE run = ?", row.run)
      .toArray()[0];
    if (old && old.rev >= rev) return false;
    if (old && old.workflow === row.workflow && old.started_at === row.startedAt) {
      // No indexed column changed (the usual case: a step went by): the two indexes are left alone.
      this.sql.exec("UPDATE runs SET status = ?, rev = ?, row = ? WHERE run = ?", row.status, rev, JSON.stringify(row), row.run);
      return true;
    }
    this.sql.exec(
      `INSERT INTO runs (run, workflow, status, started_at, rev, row) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (run) DO UPDATE SET workflow = excluded.workflow, status = excluded.status,
         started_at = excluded.started_at, rev = excluded.rev, row = excluded.row`,
      row.run,
      row.workflow,
      row.status,
      row.startedAt,
      rev,
      JSON.stringify(row),
    );
    return true;
  }

  getRow(run: RunId): RunIndexRow | undefined {
    const r = this.sql.exec<{ row: string }>("SELECT row FROM runs WHERE run = ?", run).toArray()[0];
    return r ? (JSON.parse(r.row) as RunIndexRow) : undefined;
  }

  listRuns(q: ListRunsQuery): { runs: RunIndexRow[]; cursor?: string } {
    const limit = Math.min(Math.max(1, Math.floor(q.limit ?? DEFAULT_LIMIT)), MAX_LIMIT);
    const failedFirst = q.failedFirst === true;
    const f = failedFirst ? "(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)" : "0";
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.workflow !== undefined) {
      where.push("workflow = ?");
      args.push(q.workflow);
    }
    if (q.status && q.status.length > 0) {
      where.push(`status IN (${q.status.map(() => "?").join(", ")})`);
      args.push(...q.status);
    }
    if (q.before !== undefined) {
      where.push("started_at < ?");
      args.push(q.before);
    }
    if (q.cursor) {
      const c = decodeCursor(q.cursor);
      where.push(`(${f} < ? OR (${f} = ? AND (started_at < ? OR (started_at = ? AND run < ?))))`);
      args.push(c.f, c.f, c.s, c.s, c.r);
    }
    const sql = `SELECT ${f} AS f, started_at AS s, run AS r, row FROM runs
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY f DESC, started_at DESC, run DESC LIMIT ?`;
    const rows = this.sql.exec<{ f: number; s: number; r: string; row: string }>(sql, ...args, limit + 1).toArray();
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const out: { runs: RunIndexRow[]; cursor?: string } = { runs: page.map((r) => JSON.parse(r.row) as RunIndexRow) };
    if (rows.length > limit && last) out.cursor = encodeCursor({ f: last.f, s: last.s, r: last.r });
    return out;
  }

  /** One run per start key: the run that holds the key (this one if it was free). */
  claimStartKey(startKey: string, run: RunId): RunId {
    this.sql.exec("INSERT OR IGNORE INTO start_keys (key, run) VALUES (?, ?)", startKey, run);
    return this.sql.exec<{ run: string }>("SELECT run FROM start_keys WHERE key = ?", startKey).one().run;
  }

  getSharedState(workflow: string): Record<string, Json> {
    const out: Record<string, Json> = {};
    for (const r of this.sql.exec<{ field: string; value: string }>(
      "SELECT field, value FROM shared_state WHERE workflow = ?",
      workflow,
    )) {
      setOwn(out, r.field, JSON.parse(r.value) as Json); // a field may be called __proto__
    }
    return out;
  }

  setSharedState(workflow: string, field: string, value: Json): void {
    this.sql.exec(
      `INSERT INTO shared_state (workflow, field, value) VALUES (?, ?, ?)
       ON CONFLICT (workflow, field) DO UPDATE SET value = excluded.value`,
      workflow,
      field,
      JSON.stringify(value),
    );
  }

  /** For tests and the runs UI's counts. */
  countRuns(status?: RunStatus): number {
    return status
      ? this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM runs WHERE status = ?", status).one().n
      : this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM runs").one().n;
  }
}

function encodeCursor(c: Cursor): string {
  return btoa(JSON.stringify([c.f, c.s, c.r])).replace(/=+$/, "");
}

function decodeCursor(s: string): Cursor {
  try {
    const [f, st, r] = JSON.parse(atob(s)) as [number, number, string];
    if (typeof f !== "number" || typeof st !== "number" || typeof r !== "string") throw new Error();
    return { f, s: st, r };
  } catch {
    throw new BadRequest("cursor: isn't one a list of runs gave");
  }
}

export class BadRequest extends Error {
  /** Crosses RPC with the error: the HTTP routes answer 400 by it. */
  code = "invalid";
  constructor(message: string) {
    super(message);
    this.name = "BadRequest";
  }
}
