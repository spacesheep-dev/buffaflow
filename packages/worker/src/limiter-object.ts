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

  acquire(nodeType: string): Acquired {
    const limit = this.limits.byType[nodeType] ?? this.limits.byType["*"];
    const id = crypto.randomUUID();
    if (!limit) return { ok: true, lease: "" };
    const now = Date.now();
    this.sql.exec("DELETE FROM leases WHERE expires <= ?", now);
    this.sql.exec("DELETE FROM starts WHERE at <= ?", now - MINUTE);
    if (limit.concurrent !== undefined) {
      const held = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM leases WHERE type = ?", nodeType).one().n;
      // Nobody can say when a slot frees up: look again in a second (a release doesn't wake anyone).
      if (held >= limit.concurrent) return { ok: false, retryAt: now + 1000 };
    }
    if (limit.perMinute !== undefined) {
      const recent = this.sql
        .exec<{ n: number; first: number | null }>(
          "SELECT count(*) AS n, min(at) AS first FROM starts WHERE type = ? AND at > ?",
          nodeType,
          now - MINUTE,
        )
        .one();
      if (recent.n >= limit.perMinute) return { ok: false, retryAt: (recent.first ?? now) + MINUTE };
    }
    this.sql.exec("INSERT INTO leases (id, type, expires) VALUES (?, ?, ?)", id, nodeType, now + this.limits.leaseMs);
    this.sql.exec("INSERT INTO starts (type, at) VALUES (?, ?)", nodeType, now);
    return { ok: true, lease: id };
  }

  release(lease: string): void {
    if (lease) this.sql.exec("DELETE FROM leases WHERE id = ?", lease);
  }

  held(nodeType: string): number {
    return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM leases WHERE type = ? AND expires > ?", nodeType, Date.now()).one().n;
  }
}
