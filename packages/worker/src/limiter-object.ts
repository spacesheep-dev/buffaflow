import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";

export interface Limit {
  concurrent?: number;
  perMinute?: number;
}

export interface Limits {
  byType: Record<string, Limit>;
  /** A lease a run never released (its object died mid-step) frees itself after this long. */
  leaseMs: number;
}

const MINUTE = 60_000;
const DEFAULT_LEASE_MS = 15 * MINUTE;

export function parseLimits(json: string | undefined): Limits {
  const byType: Record<string, Limit> = {};
  let leaseMs = DEFAULT_LEASE_MS;
  if (!json) return { byType, leaseMs };
  const raw = JSON.parse(json) as Record<string, unknown>;
  for (const [k, v] of Object.entries(raw)) {
    if (k === "leaseMs" && typeof v === "number") leaseMs = v;
    else if (v && typeof v === "object") byType[k] = v as Limit;
  }
  return { byType, leaseMs };
}

export type Acquired = { ok: true; lease: string } | { ok: false; retryAt: number };

/**
 * The limiter for one scope: at most `concurrent` steps of a node type at once, and `perMinute` starts a minute.
 * A slot is a lease, so a run that dies holding one can't block its scope for longer than `leaseMs`.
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
   * the per-minute window first, then the concurrent slots.
   */
  acquire(nodeType: string, now = Date.now()): Acquired {
    const limits = this.testLimits() ?? this.limits;
    const limit = limits.byType[nodeType] ?? limits.byType["*"];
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
    this.sql.exec("INSERT INTO leases (id, type, expires) VALUES (?, ?, ?)", id, nodeType, now + limits.leaseMs);
    this.sql.exec("INSERT INTO starts (type, at) VALUES (?, ?)", nodeType, now);
    return { ok: true, lease: id };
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

  held(nodeType: string): number {
    return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM leases WHERE type = ? AND expires > ?", nodeType, Date.now()).one().n;
  }
}
