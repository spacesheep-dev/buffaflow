import { DurableObject } from "cloudflare:workers";
import { setOwn, type Graph } from "@buffaflow/core";
import type { Env, Remote } from "./env.ts";
import type { RunObject } from "./run-object.ts";

export interface Limit {
  concurrent?: number;
  perMinute?: number;
}

export interface Limits {
  byType: Record<string, Limit>;
  /** A slot taken without a hold time frees itself after this long. */
  leaseMs: number;
  /** A slot taken with a hold time (the step's timeout) frees itself this long after it. */
  graceMs: number;
}

const MINUTE = 60_000;
/** A run asks again a second after a refusal: one not seen for three of those has stopped waiting. */
const RETRY_MS = 1000;
const WAITER_STALE_MS = 3 * RETRY_MS;
const DEFAULT_LEASE_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 30_000;
/** A run holding slots of a type is asked to give them back (poked) at most this often, however many wait. */
export const POKE_EVERY_MS = 2000;
/** Starts of a per-minute type a slot carries for the run's next steps of the type (Acquired's `starts`). */
const KEEP_STARTS = 10;

export function parseLimits(json: string | undefined): Limits {
  const byType: Record<string, Limit> = {};
  let leaseMs = DEFAULT_LEASE_MS;
  let graceMs = DEFAULT_GRACE_MS;
  if (!json) return { byType, leaseMs, graceMs };
  const raw = JSON.parse(json) as Record<string, unknown>;
  for (const [k, v] of Object.entries(raw)) {
    if (k === "leaseMs" && typeof v === "number") leaseMs = v;
    else if (k === "graceMs" && typeof v === "number") graceMs = v;
    else if (v && typeof v === "object") setOwn(byType, k, v as Limit);
  }
  return { byType, leaseMs, graceMs };
}

/** A node type's limit, else the "*" one. Own keys only: a type called constructor is a type, not Object's. */
export const limitFor = (limits: Limits, nodeType: string): Limit | undefined =>
  (Object.hasOwn(limits.byType, nodeType) ? limits.byType[nodeType] : undefined) ?? limits.byType["*"];

/**
 * A run's first step's node type, when it has a limit and the graph says it without the host's node types: every node
 * nothing wires into (the event, and value nodes) wires only into one node, which isn't a flow node.
 */
export function firstStepType(graph: Graph, limits: Limits): string | undefined {
  const into = new Set(graph.wires.map((w) => w.to.node));
  const next = new Set(graph.wires.filter((w) => !into.has(w.from.node)).map((w) => w.to.node));
  const type = next.size === 1 ? graph.nodes.find((n) => next.has(n.id))?.type : undefined;
  return type && !type.startsWith("flow.") && limitFor(limits, type) ? type : undefined;
}

/**
 * `keepUntil`: until then the run may hand the slot from a finished step to its next step of the type itself, without
 * asking again (its lease still covers that step's hold time). Absent for a type with a per-minute limit, whose every
 * start must be counted here: with one, `starts` says how many of the run's next steps may start on the slot, each
 * already counted in the window (from keepUntil, until the give-back says when it began; GiveBack). `contended`: another run waits for the type, so the run keeps the slot only a little (it
 * learns the same later from a poke, RunObject.yieldSlots).
 */
export type Acquired = { ok: true; lease: string; keepUntil?: number; starts?: number; contended?: true; free?: true } | { ok: false; retryAt: number };
/** A slot given back: its lease, or, for a slot with `starts`, also when each of those the run used began. */
export type GiveBack = string | { lease: string; startedAt: number[] };
/** `count` slots asked at once: the first `granted` were given, in order (their leases), then one was refused. */
/** The Engine's slot for a run's first step, taken while the run object is made, and handed to it (RunObject.start). */
export type Grant = { type: string; lease: string; keepUntil?: number; starts?: number; contended?: true };
export type AcquiredMany = { granted: number; leases: string[]; retryAt?: number; keepUntil?: number; starts?: number[]; contended?: true; free?: true };

/**
 * The limiter for one scope: at most `concurrent` steps of a node type at once, and `perMinute` starts a minute.
 * A slot is a lease that runs out by itself: `holdMs` (the step's timeout) plus `graceMs` after it was taken, or
 * `leaseMs` when the caller gives no hold time. So a run that dies holding one, or whose give-back is lost, can't
 * keep the slot for good, and a step is never past its own deadline when its slot runs out.
 *
 * Waiting is fair across runs: a caller (`who`, its run) refused a concurrent slot is remembered while it keeps asking,
 * and a slot that frees up goes to the runs that have waited longest before anyone newer, the run that just gave it
 * back included. Without `who` a caller still waits behind them, but isn't remembered.
 */
export class LimiterObject extends DurableObject<Env> {
  private sql: SqlStorage;
  private limits: Limits;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.limits = parseLimits(env.LIMITS);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, type TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS leases_type ON leases (type);
      CREATE TABLE IF NOT EXISTS starts (type TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS starts_type ON starts (type, at);
      CREATE TABLE IF NOT EXISTS waiters (type TEXT NOT NULL, who TEXT NOT NULL, since INTEGER NOT NULL, seen INTEGER NOT NULL, PRIMARY KEY (type, who));
    `);
    // who holds each slot (its run), so one that keeps slots can be asked for them back; and the slot a start is
    // reserved for (acquire's `starts`). A table from before has no column.
    for (const column of ["leases ADD COLUMN who TEXT", "starts ADD COLUMN lease TEXT"]) {
      try {
        this.sql.exec(`ALTER TABLE ${column}`);
      } catch {
        // already there
      }
    }
  }

  /**
   * `now` is the run's clock (the run object passes it). The same rules, in the same order, as core's MemoryLimiter:
   * the per-minute window first, then the concurrent slots. `releaseFirst`: slots the caller gives back in the
   * same call, before it asks (a run that finished one step and starts the next makes one call, not two).
   */
  acquire(nodeType: string, now = Date.now(), releaseFirst?: GiveBack[], holdMs?: number, who?: string): Acquired {
    if (releaseFirst) for (const lease of releaseFirst) this.release(lease);
    const limits = this.testLimits() ?? this.limits;
    const limit = limitFor(limits, nodeType);
    // No limit for the type: the run stops asking for it for a while (RunObject FREE_MS).
    if (!limit) return { ok: true, lease: "", free: true };
    this.sql.exec("DELETE FROM leases WHERE expires <= ?", now);
    this.sql.exec("DELETE FROM starts WHERE at <= ?", now - MINUTE);
    const n = limit.perMinute === undefined ? 0 : this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM starts WHERE type = ?", nodeType).one().n;
    if (limit.perMinute !== undefined) {
      if (n >= limit.perMinute) {
        // The start that has to leave the window before another fits; while starts are reserved for kept slots, a second,
        // as those a run doesn't use come back at its give-back.
        const at = this.sql
          .exec<{ at: number }>("SELECT at FROM starts WHERE type = ? ORDER BY at LIMIT 1 OFFSET ?", nodeType, n - limit.perMinute)
          .toArray()[0]?.at;
        const reserved = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM starts WHERE type = ? AND lease IS NOT NULL", nodeType).one().n > 0;
        return { ok: false, retryAt: reserved ? now + RETRY_MS : (at ?? now) + MINUTE };
      }
    }
    if (limit.concurrent !== undefined) {
      const held = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM leases WHERE type = ?", nodeType).one().n;
      // Nobody can say when a slot frees up: look again in a second (a release doesn't wake anyone).
      if (held + this.waitersAhead(nodeType, now, who) >= limit.concurrent) {
        if (who) {
          this.sql.exec(
            "INSERT INTO waiters (type, who, since, seen) VALUES (?, ?, ?, ?) ON CONFLICT (type, who) DO UPDATE SET seen = excluded.seen",
            nodeType, who, now, now,
          );
          this.poke(nodeType, who, now);
        }
        return { ok: false, retryAt: now + RETRY_MS };
      }
      if (who) this.sql.exec("DELETE FROM waiters WHERE type = ? AND who = ?", nodeType, who);
    }
    const id = crypto.randomUUID();
    this.sql.exec("INSERT INTO leases (id, type, expires, who) VALUES (?, ?, ?, ?)", id, nodeType, now + (holdMs !== undefined ? holdMs + limits.graceMs : limits.leaseMs), who ?? null);
    // A step started within graceMs of the grant still has its whole hold time left on the lease.
    const keepUntil = now + limits.graceMs;
    const contended = limit.concurrent !== undefined && this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM waiters WHERE type = ? AND who IS NOT ?", nodeType, who ?? null).one().n > 0;
    const more = contended ? { contended: true as const } : {};
    // Only a per-minute limit reads the starts: without one, a row per slot would only grow the table every ask scans.
    if (limit.perMinute === undefined) return { ok: true, lease: id, keepUntil, ...more };
    this.sql.exec("INSERT INTO starts (type, at) VALUES (?, ?)", nodeType, now);
    // The run's next steps of the type may start on the slot without asking: those starts are counted now, each from
    // keepUntil (the last moment it may begin) until the give-back says when it did, so the window never holds more
    // than perMinute. Those not used are free again at the give-back. At most half the room left, so other slots
    // (this run's other steps of the type, other runs) still get in.
    const starts = Math.max(0, Math.min(KEEP_STARTS, Math.floor((limit.perMinute - n - 1) / 2)));
    for (let i = 0; i < starts; i++) this.sql.exec("INSERT INTO starts (type, at, lease) VALUES (?, ?, ?)", nodeType, keepUntil, id);
    return { ok: true, lease: id, keepUntil, starts, ...more };
  }

  /** When each holder (run, type) was last poked. Memory only: a new instance pokes once more, which is harmless. */
  private poked = new Map<string, number>();

  /**
   * A run waits for this type: ask the other runs holding its slots to give them back, as a run keeps a slot for its own
   * next steps for as long as its lease allows while nobody waits. Not awaited, so the waiter never waits on it; one
   * that fails or is slow leaves the waiter's own retry (RETRY_MS). Each holder at most once every POKE_EVERY_MS.
   */
  private poke(nodeType: string, who: string, now: number): void {
    const holders = this.sql.exec<{ who: string }>("SELECT DISTINCT who FROM leases WHERE type = ? AND who IS NOT NULL AND who != ?", nodeType, who).toArray();
    for (const { who: holder } of holders) {
      const key = `${holder}\u0000${nodeType}`;
      if (now - (this.poked.get(key) ?? -Infinity) < POKE_EVERY_MS) continue;
      this.poked.set(key, now);
      const run = this.env.RUN.getByName(holder) as unknown as Remote<RunObject>;
      this.ctx.waitUntil(Promise.resolve().then(() => run.yieldSlots(nodeType)).catch(() => {}));
    }
    if (this.poked.size > 1000) for (const [k, at] of this.poked) if (now - at >= POKE_EVERY_MS) this.poked.delete(k);
  }

  /** Runs still waiting for this type that come before `who`: every other one, or those that began waiting earlier. */
  private waitersAhead(nodeType: string, now: number, who: string | undefined): number {
    this.sql.exec("DELETE FROM waiters WHERE seen <= ?", now - WAITER_STALE_MS);
    const mine = who ? this.sql.exec<{ since: number }>("SELECT since FROM waiters WHERE type = ? AND who = ?", nodeType, who).toArray()[0] : undefined;
    if (!mine) return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM waiters WHERE type = ? AND who IS NOT ?", nodeType, who ?? null).one().n;
    return this.sql
      .exec<{ n: number }>("SELECT count(*) AS n FROM waiters WHERE type = ? AND who != ? AND (since < ? OR (since = ? AND who < ?))", nodeType, who, mine.since, mine.since, who)
      .one().n;
  }

  /**
   * `count` slots of one type in one call, for the wasm core, which asks for all of a pass's ready steps of a type at
   * once: the same as `count` acquires in a row that stop at the first refusal (same leases taken, same `retryAt`).
   * `releaseFirst` is given back once, before the first.
   */
  acquireMany(nodeType: string, now: number, releaseFirst: GiveBack[] | undefined, holdMs: number | undefined, count: number, who?: string): AcquiredMany {
    const leases: string[] = [];
    const starts: number[] = [];
    let keepUntil: number | undefined;
    let contended = false;
    const more = () => ({ ...(keepUntil !== undefined ? { keepUntil } : {}), ...(starts.length ? { starts } : {}), ...(contended ? { contended: true as const } : {}) });
    for (let i = 0; i < count; i++) {
      const got = this.acquire(nodeType, now, i === 0 ? releaseFirst : undefined, holdMs, who);
      if (!got.ok) return { granted: i, leases, retryAt: got.retryAt, ...more() };
      if (got.free) return { granted: count, leases: [], free: true };
      leases.push(got.lease);
      if (got.starts !== undefined) starts.push(got.starts);
      keepUntil = got.keepUntil;
      contended ||= !!got.contended;
    }
    return { granted: count, leases, ...more() };
  }

  /**
   * A slot taken without its hold time (the Engine's grant for a run's first step, Engine.start: holdMs 0, so it lasts
   * only graceMs) now lasts `holdMs` plus graceMs from `now`, or leaseMs without a hold time, never less than it had.
   * False when it's gone: it ran out or was given back.
   */
  extend(lease: string, now = Date.now(), holdMs?: number): boolean {
    const limits = this.testLimits() ?? this.limits;
    const expires = now + (holdMs !== undefined ? holdMs + limits.graceMs : limits.leaseMs);
    return this.sql.exec("UPDATE leases SET expires = max(expires, ?) WHERE id = ? AND expires > ?", expires, lease, now).rowsWritten > 0;
  }

  /** Test only (ALLOW_TEST_CLOCK = "1"): this scope's limits in place of LIMITS, and a clean slate. */
  testSetLimits(json: string | null): void {
    if (this.env.ALLOW_TEST_CLOCK !== "1") throw new Error("test limits are off");
    this.sql.exec("CREATE TABLE IF NOT EXISTS test_limits (json TEXT)");
    this.sql.exec("DELETE FROM test_limits");
    this.sql.exec("DELETE FROM leases");
    this.sql.exec("DELETE FROM starts");
    this.sql.exec("DELETE FROM waiters");
    if (json !== null) this.sql.exec("INSERT INTO test_limits (json) VALUES (?)", json);
  }

  private testLimits(): Limits | undefined {
    if (this.env.ALLOW_TEST_CLOCK !== "1") return undefined;
    this.sql.exec("CREATE TABLE IF NOT EXISTS test_limits (json TEXT)");
    const row = this.sql.exec<{ json: string }>("SELECT json FROM test_limits").toArray()[0];
    return row ? parseLimits(row.json) : undefined;
  }

  release(back: GiveBack): void {
    const lease = typeof back === "string" ? back : back.lease;
    if (!lease) return;
    this.sql.exec("DELETE FROM leases WHERE id = ?", lease);
    // The slot's reserved starts: those the run used count from when they began, the rest are free. A bare lease
    // (a run object from before) leaves them all counted, from keepUntil, as does a give-back that's lost.
    if (typeof back === "string") return;
    for (const at of back.startedAt) this.sql.exec("UPDATE starts SET at = ?, lease = NULL WHERE rowid = (SELECT rowid FROM starts WHERE lease = ? LIMIT 1)", at, lease);
    this.sql.exec("DELETE FROM starts WHERE lease = ?", lease);
  }

  /** The live slots a run holds (`who`), for a new instance of its object to take over from a dead one. */
  heldBy(who: string, now = Date.now()): { lease: string; type: string }[] {
    return this.sql.exec<{ lease: string; type: string }>("SELECT id AS lease, type FROM leases WHERE who = ? AND expires > ? ORDER BY expires", who, now).toArray();
  }

  releaseAll(leases: GiveBack[]): void {
    for (const lease of leases) this.release(lease);
  }

  held(nodeType: string): number {
    return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM leases WHERE type = ? AND expires > ?", nodeType, Date.now()).one().n;
  }
}
