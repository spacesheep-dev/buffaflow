// Deterministic stand-ins for everything EngineOptions takes: a memory store, a clock that only moves when told,
// a timer that only records, two locks (one real, one that lets writers race), sequential ids and a scripted host.
// Nothing here reads the wall clock or Math.random: a seed and a schedule give the same journal every time.

import { createHash } from "node:crypto";
import {
  ConflictError,
  type BlobRef,
  type Clock,
  type Host,
  type Ids,
  type JournalEntry,
  type Json,
  type ListRunsQuery,
  type Lock,
  type NewEntry,
  type NodeTypeInfo,
  type RunId,
  type RunIndexRow,
  type RunStore,
  type StepRequest,
  type StepResult,
  type Timer,
} from "../../src/index.ts";
import { NODE_TYPES, isFlow } from "./dialect.ts";

/** A pause the race tests hand to fast-check's scheduler; elsewhere a plain microtask. */
export type Gate = (label: string) => Promise<void>;
export const noGate: Gate = async () => {};

// ---------- store ----------

export class MemStore implements RunStore {
  journals = new Map<RunId, JournalEntry[]>();
  index = new Map<RunId, RunIndexRow>();
  startKeys = new Map<string, RunId>();
  blobs = new Map<string, Uint8Array>();
  shared = new Map<string, Record<string, Json>>();
  /** Every ConflictError this store threw. */
  conflicts = 0;
  appends = 0;
  gate: Gate;

  constructor(gate: Gate = noGate) {
    this.gate = gate;
  }

  async append(run: RunId, entries: NewEntry[], expectSeq: number): Promise<number> {
    await this.gate(`append ${run}@${expectSeq}`);
    // From here on synchronous: the check and the write are one step, as a store's transaction is.
    const j = this.journals.get(run) ?? [];
    const actual = j.length;
    if (actual !== expectSeq) {
      this.conflicts++;
      throw new ConflictError(run, expectSeq, actual);
    }
    if (entries.length === 0) return actual;
    const numbered = entries.map((e, i) => ({ ...structuredClone(e), seq: expectSeq + i + 1 }) as JournalEntry);
    this.journals.set(run, [...j, ...numbered]);
    this.appends++;
    return expectSeq + entries.length;
  }

  async read(run: RunId, afterSeq = 0, limit?: number): Promise<JournalEntry[]> {
    await this.gate(`read ${run}`);
    const all = (this.journals.get(run) ?? []).filter((e) => e.seq > afterSeq);
    return structuredClone(limit === undefined ? all : all.slice(0, limit));
  }

  async lastSeq(run: RunId): Promise<number> {
    await this.gate(`lastSeq ${run}`);
    return this.journals.get(run)?.length ?? 0;
  }

  async putIndex(row: RunIndexRow): Promise<void> {
    this.index.set(row.run, structuredClone(row));
  }
  async getIndex(run: RunId): Promise<RunIndexRow | undefined> {
    const r = this.index.get(run);
    return r && structuredClone(r);
  }
  async listRuns(q: ListRunsQuery): Promise<{ runs: RunIndexRow[]; cursor?: string }> {
    let rows = [...this.index.values()].filter(
      (r) =>
        (q.scope === undefined || r.scope === q.scope) &&
        (q.workflow === undefined || r.workflow === q.workflow) &&
        (q.status === undefined || q.status.includes(r.status)) &&
        (q.before === undefined || r.startedAt < q.before),
    );
    rows.sort((a, b) => b.startedAt - a.startedAt || (a.run < b.run ? 1 : -1));
    if (q.failedFirst) rows = [...rows.filter((r) => r.status === "failed"), ...rows.filter((r) => r.status !== "failed")];
    const start = q.cursor ? Number(q.cursor) : 0;
    const limit = Math.min(q.limit ?? 50, 500);
    const page = rows.slice(start, start + limit);
    return start + limit < rows.length ? { runs: structuredClone(page), cursor: String(start + limit) } : { runs: structuredClone(page) };
  }

  async claimStartKey(scope: string, startKey: string, run: RunId): Promise<RunId> {
    const k = `${scope}\u0000${startKey}`;
    const held = this.startKeys.get(k);
    if (held) return held;
    this.startKeys.set(k, run);
    return run;
  }

  async putBlob(data: Uint8Array): Promise<BlobRef> {
    const blob = "sha256:" + createHash("sha256").update(data).digest("hex");
    this.blobs.set(blob, new Uint8Array(data));
    return { blob, bytes: data.byteLength };
  }
  async getBlob(ref: BlobRef): Promise<Uint8Array> {
    const b = this.blobs.get(ref.blob);
    if (!b) throw new Error(`no blob ${ref.blob}`);
    return new Uint8Array(b);
  }

  async getSharedState(scope: string, workflow: string): Promise<Record<string, Json>> {
    return structuredClone(this.shared.get(`${scope}\u0000${workflow}`) ?? {});
  }
  async setSharedState(scope: string, workflow: string, field: string, value: Json): Promise<void> {
    const k = `${scope}\u0000${workflow}`;
    this.shared.set(k, { ...(this.shared.get(k) ?? {}), [field]: structuredClone(value) });
  }

  entries(run: RunId): JournalEntry[] {
    return this.journals.get(run) ?? [];
  }
}

// ---------- time ----------

export class FakeClock implements Clock {
  t: number;
  constructor(t = 1_800_000_000_000) {
    this.t = t;
  }
  now(): number {
    return this.t;
  }
  advanceTo(t: number): void {
    if (t > this.t) this.t = t;
  }
}

export class FakeTimer implements Timer {
  pending = new Map<RunId, number>();
  calls: { op: "wakeAt" | "clear"; run: RunId; at?: number }[] = [];
  async wakeAt(run: RunId, at: number): Promise<void> {
    this.calls.push({ op: "wakeAt", run, at });
    this.pending.set(run, at);
  }
  async clear(run: RunId): Promise<void> {
    this.calls.push({ op: "clear", run });
    this.pending.delete(run);
  }
}

// ---------- locks ----------

/** One writer per run, in call order. */
export class MutexLock implements Lock {
  private tails = new Map<RunId, Promise<unknown>>();
  async withRun<T>(run: RunId, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(run) ?? Promise.resolve();
    const mine = prev.then(fn, fn);
    this.tails.set(run, mine.catch(() => {}));
    return mine;
  }
}

/** No lock at all: two engines on one store race, and only the store's expectSeq stands between them. */
export class OpenLock implements Lock {
  async withRun<T>(_run: RunId, fn: () => Promise<T>): Promise<T> {
    return fn();
  }
}

export class SeqIds implements Ids {
  n = 0;
  run(): RunId {
    this.n++;
    return "run_" + String(this.n).padStart(26, "0");
  }
}

// ---------- host ----------

/** What the host answers for one test.act node, whatever step of it is asked. */
export interface ActPlan {
  /** Retryable failures before it succeeds. */
  fails: number;
  /** First attempt fails with retryable: false. */
  fatal?: boolean;
  /** First call answers wait-on-event; the driver then sends the signal or lets it time out. */
  wait?: "signal" | "timeout";
  /**
   * First attempt fails with unknownOutcome: the step parks for a person and is never retried by itself. The driver
   * then answers {step, decision} with this decision, or stays silent until the 7-day ask times out.
   */
  unknown?: "skip" | "retry" | "fail" | "silent";
  /** Its output is over STORE_INLINE_LIMIT, so the journal must hold a BlobRef. */
  big?: boolean;
  /** The value its "in" input must arrive with (a data wire from another node's output). */
  expectIn?: string;
}

export const BIG = 20 * 1024;
export const outValue = (node: string, big?: boolean) => (big ? `v:${node}:` + "x".repeat(BIG) : `v:${node}`);
export const WAIT_TIMEOUT = "1h";

export interface HostCall {
  key: string;
  step: string;
  node: string;
  type: string;
  attempt: number;
  input: Record<string, Json>;
  deadline: number;
  now: number;
  answer: StepResult;
}

export class ScriptedHost implements Host {
  calls: HostCall[] = [];
  /** Anything the host saw that the contract forbids: a flow node, a wrong key, a bad input. */
  problems: string[] = [];
  /** nodeType lookups by name. */
  lookups: string[] = [];
  private seen = new Map<string, number>();
  plans: Record<string, ActPlan>;
  clock: Clock;
  gate: Gate;

  constructor(plans: Record<string, ActPlan>, clock: Clock, gate: Gate = noGate) {
    this.plans = plans;
    this.clock = clock;
    this.gate = gate;
  }

  nodeType(name: string): NodeTypeInfo | undefined {
    this.lookups.push(name);
    return NODE_TYPES[name];
  }

  async runStep(req: StepRequest): Promise<StepResult> {
    await this.gate(`runStep ${req.key}#${req.attempt}`);
    const node = req.node.id;
    if (isFlow(req.node.type)) this.problems.push(`host asked to run flow node ${node} (${req.node.type})`);
    if (req.key !== `${req.run}/${req.step}`) this.problems.push(`step ${req.step}: key ${req.key} is not "<run>/<step>"`);
    if (!(req.attempt >= 1)) this.problems.push(`step ${req.step}: attempt ${req.attempt}`);
    if (!(req.deadline > this.clock.now())) this.problems.push(`step ${req.step}: deadline ${req.deadline} not after now`);
    const plan = this.plans[node] ?? { fails: 0 };
    if (plan.expectIn !== undefined && req.input.in !== plan.expectIn) {
      const got = typeof req.input.in === "string" ? req.input.in.slice(0, 40) : JSON.stringify(req.input.in)?.slice(0, 80);
      this.problems.push(`step ${req.step}: input "in" is ${got}, not the wired value`);
    }
    const n = (this.seen.get(req.key) ?? 0) + 1;
    this.seen.set(req.key, n);
    const answer = this.answer(plan, req);
    this.calls.push({ key: req.key, step: req.step, node, type: req.node.type, attempt: req.attempt, input: req.input, deadline: req.deadline, now: this.clock.now(), answer });
    return structuredClone(answer);
  }

  private answer(plan: ActPlan, req: StepRequest): StepResult {
    const done: StepResult = { done: { outputs: { out: outValue(req.node.id, plan.big) } } };
    // semantics.md section 5: a step resumed after its wait is called again with `resume`.
    const resume = req.resume;
    if (resume && "timedOut" in resume) return { done: { outputs: {}, port: "timeout" } };
    if (resume && "signal" in resume) return done;
    if (plan.unknown) return req.attempt === 1 ? { failed: { message: "send timed out", unknownOutcome: true } } : done;
    if (plan.fatal) return { failed: { message: "refused", retryable: false } };
    if (plan.wait) return { wait: { on: "event", match: { name: "go", where: { key: req.key } }, timeout: WAIT_TIMEOUT } };
    if (req.attempt <= plan.fails) return { failed: { message: `flaky ${req.attempt}`, retryable: true } };
    return done;
  }

  callsFor(key: string): HostCall[] {
    return this.calls.filter((c) => c.key === key);
  }
}
