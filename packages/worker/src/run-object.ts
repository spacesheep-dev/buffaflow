import { DurableObject } from "cloudflare:workers";
import { createEngine } from "@graph-engine/core";
import type {
  EngineApi,
  EngineOptions,
  Graph,
  JournalEntry,
  Json,
  Limiter,
  Lock,
  NodeTypeInfo,
  RunId,
  RunIndexRow,
  RunStore,
  RunView,
  Signal,
  StartRequest,
  StepId,
  Timer,
} from "@graph-engine/core";
import type { Env, Remote } from "./env.ts";
import type { IndexObject } from "./index-object.ts";
import type { LimiterObject } from "./limiter-object.ts";
import { RunSql } from "./run-store.ts";

/** A node type fetched from the host is fetched again after this long, so a long-lived run sees new versions. */
const NODE_TYPE_TTL_MS = 5 * 60_000;
/** Index rows that didn't reach the IndexObject are pushed again after this long (then longer, up to a minute). */
const INDEX_RETRY_MS = 1000;
const INDEX_RETRY_MAX_MS = 60_000;

const enc = new TextEncoder();

/**
 * One run: its journal on this object's SQLite, its timer on this object's alarm, and this object as its lock.
 *
 * The alarm does three jobs, and is set to the earliest of them:
 *  - `timer_at`: the engine's Timer.wakeAt (a wait's deadline, a retry's time);
 *  - `lease_at`: while the engine is working, a wake a little ahead. If this object dies mid-step (a crash, a
 *    deploy, an abort), nothing else would ever call it again: the alarm does, and wake() resumes the run;
 *  - `index_retry_at`: an index row that hasn't reached the scope's IndexObject yet.
 */
export class RunObject extends DurableObject<Env> {
  private db: RunSql;
  private engine: EngineApi;
  private run: RunId | undefined;
  private types = new Map<string, NodeTypeInfo>();
  private watchers = new Set<WritableStreamDefaultWriter<Uint8Array>>();
  private lockTail: Promise<unknown> = Promise.resolve();
  private working = 0;
  private lastProgress = 0;
  private pushing: Promise<void> | undefined;
  private resumeAfterMs: number;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = new RunSql(ctx.storage);
    this.run = this.db.get("run");
    this.resumeAfterMs = Number(env.RESUME_AFTER_MS ?? 10_000) || 10_000;
    for (const [name, t] of this.db.nodeTypes()) this.types.set(name, t.info as unknown as NodeTypeInfo);
    this.engine = createEngine(this.options());
  }

  // ---------- the engine's calls, for the Engine entrypoint ----------

  async start(run: RunId, req: StartRequest): Promise<{ run: RunId; existing: boolean }> {
    this.bind(run);
    await this.loadNodeTypes(req.graph, undefined);
    return this.working_(() => this.engine.start(req));
  }

  async signal(run: RunId, signal: Signal): Promise<void> {
    return this.change(run, () => this.engine.signal(run, signal));
  }

  async cancel(run: RunId, reason: string, actor?: Json): Promise<void> {
    return this.change(run, () => this.engine.cancel(run, reason, actor));
  }

  async wake(run: RunId): Promise<void> {
    return this.change(run, () => this.engine.wake(run));
  }

  async retryStep(run: RunId, step: StepId, actor?: Json): Promise<void> {
    return this.change(run, () => this.engine.retryStep(run, step, actor));
  }

  async resetToNode(run: RunId, node: string, actor?: Json): Promise<void> {
    return this.change(run, () => this.engine.resetToNode(run, node, actor));
  }

  async getRun(run: RunId): Promise<RunView | undefined> {
    return this.engine.getRun(run);
  }

  async listRunEvents(run: RunId, afterSeq?: number, limit?: number): Promise<JournalEntry[]> {
    return this.engine.listRunEvents(run, afterSeq, limit);
  }

  async getPayload(run: RunId, seq: number): Promise<Json> {
    return this.engine.getPayload(run, seq);
  }

  async exportJournal(run: RunId): Promise<string> {
    return this.engine.exportJournal(run);
  }

  /**
   * New journal entries as they're written, one JSON entry per line, starting after `afterSeq`. Ends after
   * run_ended. Dies with this object (a deploy, a crash): the reader reconnects with the last seq it saw.
   */
  watch(run: RunId, afterSeq = 0): ReadableStream<Uint8Array> {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const send = (entries: JournalEntry[]) => {
      if (entries.length === 0) return;
      writer.write(enc.encode(entries.map((e) => JSON.stringify(e) + "\n").join(""))).catch(() => this.watchers.delete(writer));
    };
    // The SQLite read is synchronous, so no append can land between it and joining the watchers.
    const past = this.run === run ? this.db.read(afterSeq) : [];
    send(past);
    if (past.some((e) => e.type === "run_ended") || (this.run === run && this.ended())) {
      writer.close().catch(() => {});
    } else {
      this.watchers.add(writer);
      writer.closed.catch(() => this.watchers.delete(writer));
    }
    return readable;
  }

  // ---------- for tests and operators ----------

  status(): { run?: RunId; lastSeq: number; timerAt?: number; leaseAt?: number; indexPending: boolean; alarmAt: number | null } {
    return {
      ...(this.run ? { run: this.run } : {}),
      lastSeq: this.db.lastSeq(),
      ...(this.db.getNum("timer_at") !== undefined ? { timerAt: this.db.getNum("timer_at") } : {}),
      ...(this.db.getNum("lease_at") !== undefined ? { leaseAt: this.db.getNum("lease_at") } : {}),
      indexPending: this.db.unpushed() !== undefined,
      alarmAt: this.db.getNum("alarm_at") ?? null,
    };
  }

  // ---------- the alarm ----------

  async alarm(): Promise<void> {
    const now = Date.now();
    this.db.del("alarm_at");
    if (this.db.unpushed()) await this.pushIndex();

    let wake = false;
    const timerAt = this.db.getNum("timer_at");
    if (timerAt !== undefined && timerAt <= now) wake = true;
    const leaseAt = this.db.getNum("lease_at");
    if (leaseAt !== undefined && leaseAt <= now) {
      // Still working in this instance (a long step): look again later. Otherwise this object died mid-run.
      if (this.alive(now)) this.db.set("lease_at", now + this.resumeAfterMs);
      else wake = true;
    }
    if (wake && this.run) {
      const run = this.run;
      try {
        await this.change(run, () => this.engine.wake(run));
        // A deadline that fired and wasn't set again by the engine is done with.
        if (this.db.getNum("timer_at") === timerAt && timerAt !== undefined && timerAt <= now) this.db.del("timer_at");
      } catch (err) {
        console.error(`wake ${run} failed`, err);
        this.db.set("lease_at", Date.now() + this.resumeAfterMs);
      }
    }
    await this.schedule();
  }

  // ---------- inside ----------

  private bind(run: RunId): void {
    if (this.run && this.run !== run) throw new Error(`this object holds ${this.run}, not ${run}`);
    this.run = run;
  }

  /** A change to an existing run: fetch its node types, then run the engine call while holding the lease. */
  private async change<T>(run: RunId, fn: () => Promise<T>): Promise<T> {
    if (this.run === undefined) this.run = this.db.get("run") ?? run;
    if (this.run === run) {
      const first = this.db.first();
      if (first?.type === "run_started") await this.loadNodeTypes(first.graph, first.nodeTypes);
    }
    return this.working_(fn);
  }

  private async working_<T>(fn: () => Promise<T>): Promise<T> {
    this.working++;
    if (this.db.getNum("lease_at") === undefined) {
      this.db.set("lease_at", Date.now() + this.resumeAfterMs);
      await this.schedule();
    }
    try {
      return await fn();
    } finally {
      this.working--;
      if (this.working === 0) {
        // Still running (the engine carries on after the call returns, or a retry is due): keep a wake ahead.
        if (this.ended() || this.parked()) this.db.del("lease_at");
        else this.db.set("lease_at", Date.now() + this.resumeAfterMs);
        await this.schedule();
      }
    }
  }

  private alive(now: number): boolean {
    return this.working > 0 || now - this.lastProgress < this.resumeAfterMs;
  }

  private ended(): boolean {
    const row = this.run ? this.db.getIndex(this.run) : undefined;
    return row !== undefined && (row.status === "done" || row.status === "failed" || row.status === "cancelled");
  }

  /** Waiting on something outside (a signal, a time): its Timer holds any deadline, no lease needed. */
  private parked(): boolean {
    const row = this.run ? this.db.getIndex(this.run) : undefined;
    return row?.status === "waiting";
  }

  /** Set the alarm to the earliest of the timer, the lease and an index retry. */
  private async schedule(): Promise<void> {
    const times = ["timer_at", "lease_at", "index_retry_at"]
      .map((k) => this.db.getNum(k))
      .filter((t): t is number => t !== undefined);
    const at = times.length ? Math.min(...times) : undefined;
    const current = this.db.getNum("alarm_at");
    if (at === current) return;
    if (at === undefined) {
      this.db.del("alarm_at");
      await this.ctx.storage.deleteAlarm();
    } else {
      this.db.set("alarm_at", at);
      await this.ctx.storage.setAlarm(at);
    }
  }

  private async loadNodeTypes(graph: Graph, pinned: Record<string, string> | undefined): Promise<void> {
    const now = Date.now();
    const cached = this.db.nodeTypes();
    const names = [...new Set(graph.nodes.map((n) => n.type).filter((t) => !t.startsWith("flow.")))];
    const stale = names.filter((name) => {
      const c = cached.get(name);
      if (!c) return true;
      if (now - c.fetchedAt > NODE_TYPE_TTL_MS) return true;
      // The run started on another version than the one we hold: ask again, so a resumed run sees the change.
      const v = (c.info as unknown as NodeTypeInfo).version;
      return pinned !== undefined && pinned[name] !== undefined && pinned[name] !== v;
    });
    if (stale.length === 0) return;
    try {
      const infos = await this.env.HOST.nodeTypes(stale);
      for (const info of infos) {
        this.db.putNodeType(info.name, info as unknown as Json, now);
        this.types.set(info.name, info);
      }
    } catch (err) {
      // The host is down: carry on with what we hold. An unknown type fails the run at start, as it should.
      console.error("nodeTypes failed", err);
    }
  }

  private options(): EngineOptions {
    const db = this.db;
    const self = this;
    const index = (scope: string) => this.env.INDEX.getByName(scope) as unknown as Remote<IndexObject>;

    const store: RunStore = {
      async append(run, entries, expectSeq) {
        self.bind(run);
        if (db.get("run") === undefined) db.set("run", run);
        const written = db.append(run, entries, expectSeq);
        self.lastProgress = Date.now();
        self.notify(written);
        return written[written.length - 1]?.seq ?? expectSeq;
      },
      async read(run, afterSeq, limit) {
        return run === self.run ? db.read(afterSeq ?? 0, limit) : [];
      },
      async lastSeq(run) {
        return run === self.run ? db.lastSeq() : 0;
      },
      async putIndex(row: RunIndexRow) {
        db.putIndex(row);
        self.pushIndexSoon();
      },
      async getIndex(run) {
        return run === self.run ? db.getIndex(run) : undefined;
      },
      async listRuns(q) {
        if (!q.scope) throw new Error("listRuns needs a scope");
        return index(q.scope).listRuns(q);
      },
      async claimStartKey(scope, startKey, run) {
        return index(scope).claimStartKey(startKey, run);
      },
      async putBlob(data) {
        return db.putBlob(data);
      },
      async getBlob(ref) {
        return db.getBlob(ref);
      },
      async getSharedState(scope, workflow) {
        return index(scope).getSharedState(workflow);
      },
      async setSharedState(scope, workflow, field, value) {
        await index(scope).setSharedState(workflow, field, value);
      },
    };

    const timer: Timer = {
      async wakeAt(run, at) {
        if (run !== self.run) return;
        db.set("timer_at", at);
        await self.schedule();
      },
      async clear(run) {
        if (run !== self.run) return;
        db.del("timer_at");
        await self.schedule();
      },
    };

    // One object per run, and one engine per object: a queue in memory is the run's lock.
    const lock: Lock = {
      withRun<T>(_run: RunId, fn: () => Promise<T>): Promise<T> {
        const next = self.lockTail.then(fn, fn);
        self.lockTail = next.catch(() => {});
        return next;
      },
    };

    const limiter: Limiter = {
      async acquire(scope, nodeType) {
        const stub = self.env.LIMITER.getByName(scope) as unknown as Remote<LimiterObject>;
        const got = await stub.acquire(nodeType);
        if (!got.ok) return { ok: false, retryAt: got.retryAt };
        const lease = got.lease;
        return { ok: true, release: async () => void (await stub.release(lease)) };
      },
    };

    return {
      store,
      timer,
      lock,
      limiter,
      clock: { now: () => Date.now() },
      ids: {
        run() {
          if (!self.run) throw new Error("no run id bound to this object");
          return self.run;
        },
      },
      host: {
        runStep: (req) => this.env.HOST.run(req),
        cancelJob: async (req) => {
          await this.env.HOST.cancelJob?.(req);
        },
        nodeType: (name) => this.types.get(name),
      },
    };
  }

  private notify(entries: JournalEntry[]): void {
    if (this.watchers.size === 0) return;
    const bytes = enc.encode(entries.map((e) => JSON.stringify(e) + "\n").join(""));
    const ended = entries.some((e) => e.type === "run_ended");
    for (const w of this.watchers) {
      w.write(bytes).catch(() => this.watchers.delete(w));
      if (ended) {
        w.close().catch(() => {});
        this.watchers.delete(w);
      }
    }
  }

  /** Push the index row now, in the background; the alarm retries if it doesn't land. */
  private pushIndexSoon(): void {
    if (this.db.getNum("index_retry_at") === undefined) {
      this.db.set("index_retry_at", Date.now() + INDEX_RETRY_MS);
      void this.schedule();
    }
    this.ctx.waitUntil(this.pushIndex());
  }

  private pushIndex(): Promise<void> {
    // One push at a time; a row written meanwhile goes out right after.
    if (this.pushing) return (this.pushing = this.pushing.then(() => this.pushOnce()));
    const p = this.pushOnce().finally(() => {
      if (this.pushing === p) this.pushing = undefined;
    });
    return (this.pushing = p);
  }

  private async pushOnce(): Promise<void> {
    for (;;) {
      const pending = this.db.unpushed();
      if (!pending) break;
      try {
        await (this.env.INDEX.getByName(pending.row.scope) as unknown as Remote<IndexObject>).putRow(pending.row, pending.rev);
        this.db.markPushed(pending.row.run, pending.rev);
        this.db.del("index_tries");
      } catch (err) {
        console.error(`index row for ${pending.row.run} not written`, err);
        const tries = (this.db.getNum("index_tries") ?? 0) + 1;
        this.db.set("index_tries", tries);
        this.db.set("index_retry_at", Date.now() + Math.min(INDEX_RETRY_MS * 2 ** tries, INDEX_RETRY_MAX_MS));
        await this.schedule();
        return;
      }
    }
    this.db.del("index_retry_at");
    await this.schedule();
  }
}
