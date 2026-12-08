import { DurableObject } from "cloudflare:workers";
import { setOwn } from "@buffaflow/core";
import type { Env } from "./env.ts";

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
const DEFAULT_LEASE_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 30_000;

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

export type Acquired = { ok: true; lease: string } | { ok: false; retryAt: number };
/** `count` slots asked at once: the first `granted` were given, in order (their leases), then one was refused. */
export type AcquiredMany = { granted: number; leases: string[]; retryAt?: number };

/**
 * The limiter for one scope: at most `concurrent` steps of a node type at once, and `perMinute` starts a minute.
 * A slot is a lease that runs out by itself: `holdMs` (the step's timeout) plus `graceMs` after it was taken, or
 * `leaseMs` when the caller gives no hold time. So a run that dies holding one, or whose give-back is lost, can't
 * keep the slot for good, and a step is never past its own deadline when its slot runs out.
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
    `);
  }

  /**
   * `now` is the run's clock (the run object passes it). The same rules, in the same order, as core's MemoryLimiter:
   * the per-minute window first, then the concurrent slots. `releaseFirst`: slots the caller gives back in the
   * same call, before it asks (a run that finished one step and starts the next makes one call, not two).
   */
  acquire(nodeType: string, now = Date.now(), releaseFirst?: string[], holdMs?: number): Acquired {
    if (releaseFirst) for (const lease of releaseFirst) this.release(lease);
    const limits = this.testLimits() ?? this.limits;
    const limit = limitFor(limits, nodeType);
    if (!limit) return { ok: true, lease: "" };
    this.sql.exec("DELETE FROM leases WHERE expires <= ?", now);
    this.sql.exec("DELETE FROM starts WHERE at <= ?", now - MINUTE);
    if (limit.perMinute !== undefined) {
      const n = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM starts WHERE type = ?", nodeType).one().n;
      if (n >= limit.perMinute) {
        // The start that has to leave the window before another fits.
        const at = this.sql
          .exec<{ at: number }>("SELECT at FROM starts WHERE type = ? ORDER BY at LIMIT 1 OFFSET ?", nodeType, n - limit.perMinute)
          .toArray()[0]?.at;
        return { ok: false, retryAt: (at ?? now) + MINUTE };
      }
    }
    if (limit.concurrent !== undefined) {
      const held = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM leases WHERE type = ?", nodeType).one().n;
      // Nobody can say when a slot frees up: look again in a second (a release doesn't wake anyone).
      if (held >= limit.concurrent) return { ok: false, retryAt: now + 1000 };
    }
    const id = crypto.randomUUID();
    this.sql.exec("INSERT INTO leases (id, type, expires) VALUES (?, ?, ?)", id, nodeType, now + (holdMs !== undefined ? holdMs + limits.graceMs : limits.leaseMs));
    // Only a per-minute limit reads the starts: without one, a row per slot would only grow the table every ask scans.
    if (limit.perMinute !== undefined) this.sql.exec("INSERT INTO starts (type, at) VALUES (?, ?)", nodeType, now);
    return { ok: true, lease: id };
  }

  /**
   * `count` slots of one type in one call, for the wasm core, which asks for all of a pass's ready steps of a type at
   * once: the same as `count` acquires in a row that stop at the first refusal (same leases taken, same `retryAt`).
   * `releaseFirst` is given back once, before the first.
   */
  acquireMany(nodeType: string, now: number, releaseFirst: string[] | undefined, holdMs: number | undefined, count: number): AcquiredMany {
    const leases: string[] = [];
    for (let i = 0; i < count; i++) {
      const got = this.acquire(nodeType, now, i === 0 ? releaseFirst : undefined, holdMs);
      if (!got.ok) return { granted: i, leases, retryAt: got.retryAt };
      leases.push(got.lease);
    }
    return { granted: count, leases };
  }

  /** Test only (ALLOW_TEST_CLOCK = "1"): this scope's limits in place of LIMITS, and a clean slate. */
  testSetLimits(json: string | null): void {
    if (this.env.ALLOW_TEST_CLOCK !== "1") throw new Error("test limits are off");
    this.sql.exec("CREATE TABLE IF NOT EXISTS test_limits (json TEXT)");
    this.sql.exec("DELETE FROM test_limits");
    this.sql.exec("DELETE FROM leases");
    this.sql.exec("DELETE FROM starts");
    if (json !== null) this.sql.exec("INSERT INTO test_limits (json) VALUES (?)", json);
  }

  private testLimits(): Limits | undefined {
    if (this.env.ALLOW_TEST_CLOCK !== "1") return undefined;
    this.sql.exec("CREATE TABLE IF NOT EXISTS test_limits (json TEXT)");
    const row = this.sql.exec<{ json: string }>("SELECT json FROM test_limits").toArray()[0];
    return row ? parseLimits(row.json) : undefined;
  }

  release(lease: string): void {
    if (lease) this.sql.exec("DELETE FROM leases WHERE id = ?", lease);
  }

  releaseAll(leases: string[]): void {
    for (const lease of leases) this.release(lease);
  }

  held(nodeType: string): number {
    return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM leases WHERE type = ? AND expires > ?", nodeType, Date.now()).one().n;
  }
}
