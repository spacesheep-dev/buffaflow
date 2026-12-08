// The order of a list of waiting runs (ListRunsQuery.order "waiting"), in one place: the in-memory store sorts with
// it, and the stores with SQL build the same key from their columns.
import type { ListRunsQuery, RunIndexRow, WaitOn } from "./contract.ts";
import { EngineError } from "./util.ts";

/** What a run can wait on, in the list's order: questions first. */
export const WAIT_ORDER: readonly WaitOn[] = ["answer", "event", "job", "time"];

/** Where a row with no deadline sorts: after every one that has one. */
export const NO_DEADLINE = Number.MAX_SAFE_INTEGER;

/** 0 for a question … 3 for a timer, and 4 for a row that doesn't say (written before rows said it): last. */
export function waitRank(on: WaitOn | undefined): number {
  const i = on === undefined ? -1 : WAIT_ORDER.indexOf(on);
  return i < 0 ? WAIT_ORDER.length : i;
}

/** A waiting row's place in the list: kind, deadline, when it last moved, and its id to break ties. Also the cursor. */
export interface WaitingKey {
  k: number;
  d: number;
  u: number;
  r: string;
}

export function waitingKey(row: RunIndexRow): WaitingKey {
  return { k: waitRank(row.waitingOn), d: row.deadline ?? NO_DEADLINE, u: row.updatedAt, r: row.run };
}

export function compareWaiting(a: WaitingKey, b: WaitingKey): number {
  return a.k - b.k || a.d - b.d || a.u - b.u || (a.r < b.r ? -1 : a.r > b.r ? 1 : 0);
}

/** A cursor's key, or undefined when it isn't one of this order's. */
export function waitingCursor(cursor: string): WaitingKey | undefined {
  try {
    const c = JSON.parse(cursor) as Partial<WaitingKey> | null;
    if (c && typeof c.k === "number" && typeof c.d === "number" && typeof c.u === "number" && typeof c.r === "string") return { k: c.k, d: c.d, u: c.u, r: c.r };
  } catch {
    // not JSON: not a cursor
  }
  return undefined;
}

/** What ListRuns refuses, the same from every store: the waiting order with a filter it replaces, and a kind filter without it. */
export function checkListQuery(q: ListRunsQuery): void {
  if (q.order !== undefined && q.order !== "waiting") throw new EngineError("invalid", `order: "waiting" is the only order to ask for`);
  if (q.order === "waiting") {
    if (q.status?.length) throw new EngineError("invalid", `order "waiting" lists waiting runs only: leave out status`);
    if (q.before !== undefined) throw new EngineError("invalid", `order "waiting" doesn't take before: page with cursor`);
    if (q.failedFirst) throw new EngineError("invalid", `order "waiting" doesn't take failedFirst`);
  } else if (q.waitingOn?.length) throw new EngineError("invalid", `waitingOn needs order "waiting"`);
  for (const on of q.waitingOn ?? []) if (!WAIT_ORDER.includes(on)) throw new EngineError("invalid", `waitingOn: ${String(on)} isn't one of ${WAIT_ORDER.join(", ")}`);
}

/** The columns a store with SQL orders waiting rows by: `waiting_on` holds waitRank (null: it doesn't say). */
export const WAITING_SQL_KEY = `coalesce(waiting_on, ${WAIT_ORDER.length}), coalesce(deadline, ${NO_DEADLINE}), updated_at, run`;

/**
 * One page of waiting rows for a store with SQL (SQLite and Postgres read it the same): the WHERE and ORDER BY after
 * `SELECT … FROM runs`, its parameters, and how to cut the rows read into a page. It reads one row more than the
 * page, to know whether there is a next one. `status = 'waiting'` is written in, not passed, so an index over
 * waiting rows only can serve it.
 */
export function waitingSql(q: ListRunsQuery, ph: (n: number) => string) {
  const where = [`status = 'waiting'`];
  const params: Array<string | number> = [];
  const p = (v: string | number) => ph(params.push(v));
  if (q.scope !== undefined) where.push(`scope = ${p(q.scope)}`);
  if (q.workflow !== undefined) where.push(`workflow = ${p(q.workflow)}`);
  if (q.waitingOn?.length) where.push(`waiting_on IN (${q.waitingOn.map((on) => p(waitRank(on))).join(", ")})`);
  if (q.cursor) {
    const c = waitingCursor(q.cursor);
    if (!c) throw new Error(`bad cursor: ${q.cursor}`);
    where.push(`(${WAITING_SQL_KEY}) > (${p(c.k)}, ${p(c.d)}, ${p(c.u)}, ${p(c.r)})`);
  }
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 50), 1), 500);
  return {
    tail: ` WHERE ${where.join(" AND ")} ORDER BY ${WAITING_SQL_KEY} LIMIT ${p(limit + 1)}`,
    params,
    page(rows: RunIndexRow[]): { runs: RunIndexRow[]; cursor?: string } {
      if (rows.length <= limit) return { runs: rows };
      const runs = rows.slice(0, limit);
      return { runs, cursor: JSON.stringify(waitingKey(runs[runs.length - 1]!)) };
    },
  };
}
