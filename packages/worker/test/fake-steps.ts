import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { Json, NodeTypeInfo, RunId, StepId, StepRequest, StepResult } from "@buffaflow/core";
import { fetchHandler, hostRoutes } from "@buffaflow/connect";
import type { Env } from "../src/env.ts";

export interface TestEnv extends Env {
  LEDGER: DurableObjectNamespace<Ledger>;
}

export interface Call {
  key: string;
  run: RunId;
  step: StepId;
  type: string;
  attempt: number;
  resumed: boolean;
  at: number;
  /** The traceparent the engine sent with the call ("" when none). */
  traceparent: string;
  /** The tracestate the engine sent with it ("" when none). */
  tracestate: string;
}

/**
 * What the fake host saw: every call, and every side effect by key. A step "ran once" when its key has one effect,
 * whatever the number of calls (a call cut short by a crash is made again with the same key).
 */
export class Ledger extends DurableObject {
  private sql: SqlStorage;
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS calls (n INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, run TEXT, step TEXT, type TEXT, attempt INTEGER, resumed INTEGER, at INTEGER, traceparent TEXT, tracestate TEXT);
      CREATE TABLE IF NOT EXISTS effects (key TEXT PRIMARY KEY, n INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS gates (key TEXT PRIMARY KEY, open INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS cancels (key TEXT PRIMARY KEY, job TEXT);
      CREATE TABLE IF NOT EXISTS type_asks (n INTEGER PRIMARY KEY AUTOINCREMENT, names TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS type_calls (n INTEGER PRIMARY KEY AUTOINCREMENT, names TEXT NOT NULL, actor TEXT, scope TEXT);
    `);
  }
  call(c: Call): void {
    this.sql.exec(
      "INSERT INTO calls (key, run, step, type, attempt, resumed, at, traceparent, tracestate) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      c.key, c.run, c.step, c.type, c.attempt, c.resumed ? 1 : 0, c.at, c.traceparent, c.tracestate,
    );
  }
  /** The idempotent side effect: counted once per key, however often it's asked. */
  effect(key: string): number {
    this.sql.exec("INSERT INTO effects (key, n) VALUES (?, 1) ON CONFLICT (key) DO UPDATE SET n = n + 0", key);
    return this.sql.exec<{ n: number }>("SELECT n FROM effects WHERE key = ?", key).one().n;
  }
  calls(run?: RunId): Call[] {
    const rows = run
      ? this.sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM calls WHERE run = ? ORDER BY n", run)
      : this.sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM calls ORDER BY n");
    return rows.toArray().map((r) => ({
      key: String(r.key), run: String(r.run), step: String(r.step), type: String(r.type),
      attempt: Number(r.attempt), resumed: r.resumed === 1, at: Number(r.at), traceparent: String(r.traceparent ?? ""), tracestate: String(r.tracestate ?? ""),
    }));
  }
  effects(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.sql.exec<{ key: string; n: number }>("SELECT key, n FROM effects")) out[r.key] = r.n;
    return out;
  }
  open(key: string): void {
    this.sql.exec("INSERT INTO gates (key, open) VALUES (?, 1) ON CONFLICT (key) DO UPDATE SET open = 1", key);
  }
  isOpen(key: string): boolean {
    return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM gates WHERE key = ? AND open = 1", key).one().n > 0;
  }
  cancelled(key: string, job: string): void {
    this.sql.exec("INSERT OR REPLACE INTO cancels (key, job) VALUES (?, ?)", key, job);
  }
  /** The names one ListNodeTypes asked for (none: every type). */
  typesAsked(names: string[]): void {
    this.sql.exec("INSERT INTO type_asks (names) VALUES (?)", JSON.stringify(names));
  }
  /** One nodeTypes ask (over the binding, or ListNodeTypes over Connect), with the actor and scope the engine sent. */
  typesCalled(names: string[], actor: Json | undefined, scope: string | undefined): void {
    this.sql.exec("INSERT INTO type_calls (names, actor, scope) VALUES (?, ?, ?)", JSON.stringify(names), actor === undefined ? null : JSON.stringify(actor), scope ?? null);
  }
  typeCalls(scope: string): { names: string[]; actor?: Json; scope: string }[] {
    return this.sql.exec<{ names: string; actor: string | null; scope: string }>("SELECT names, actor, scope FROM type_calls WHERE scope = ? ORDER BY n", scope).toArray()
      .map((r) => ({ names: JSON.parse(r.names) as string[], ...(r.actor === null ? {} : { actor: JSON.parse(r.actor) as Json }), scope: r.scope }));
  }
  typeAsks(): string[][] {
    return this.sql.exec<{ names: string }>("SELECT names FROM type_asks ORDER BY n").toArray().map((r) => JSON.parse(r.names) as string[]);
  }
  cancels(): string[] {
    return this.sql.exec<{ key: string }>("SELECT key FROM cancels").toArray().map((r) => r.key);
  }
}

const exec = (name: string) => ({ name, execution: true });
const data = (name: string, type = "any") => ({ name, type });

/** The fake host's registry. Actions take one execution input "run" and give "then" and "failed". */
export const FAKE_TYPES: Record<string, NodeTypeInfo> = {
  "test.start": { name: "test.start", kind: "event", version: "1", inputs: [], outputs: [exec("then")] },
  "test.echo": { name: "test.echo", kind: "action", version: "1", inputs: [exec("run"), data("value")], outputs: [exec("then"), exec("failed"), data("value")] },
  "test.add": { name: "test.add", kind: "action", version: "1", inputs: [exec("run"), data("a", "number"), data("b", "number")], outputs: [exec("then"), exec("failed"), data("sum", "number")] },
  "test.slow": { name: "test.slow", kind: "action", version: "1", inputs: [exec("run"), data("value")], outputs: [exec("then"), exec("failed"), data("value")] },
  "test.flaky": { name: "test.flaky", kind: "action", version: "1", inputs: [exec("run"), data("failTimes", "number")], outputs: [exec("then"), exec("failed"), data("attempts", "number")] },
  "test.ask": { name: "test.ask", kind: "action", version: "1", inputs: [exec("run"), data("question", "string")], outputs: [exec("then"), exec("failed"), exec("timeout"), data("answer")] },
  "test.sleep": { name: "test.sleep", kind: "action", version: "1", inputs: [exec("run"), data("ms", "number")], outputs: [exec("then"), exec("failed")] },
  "test.job": { name: "test.job", kind: "action", version: "1", inputs: [exec("run")], outputs: [exec("then"), exec("failed"), data("result")] },
  "test.limited": { name: "test.limited", kind: "action", version: "1", inputs: [exec("run"), data("value")], outputs: [exec("then"), exec("failed"), data("value")] },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The host, as Spacesheep's Steps entrypoint would be, with canned node types. */
export class FakeSteps extends WorkerEntrypoint<TestEnv> {
  private ledger() {
    return this.env.LEDGER.getByName("ledger") as unknown as {
      call(c: Call): Promise<void>; effect(k: string): Promise<number>; isOpen(k: string): Promise<boolean>;
      cancelled(k: string, j: string): Promise<void>; typesAsked(names: string[]): Promise<void>;
      typesCalled(names: string[], actor: Json | undefined, scope: string | undefined): Promise<void>;
    };
  }

  /** The same host as HostService over Connect (host.proto), for an engine set to HOST_PROTOCOL = "connect". */
  override async fetch(req: Request): Promise<Response> {
    const res = fetchHandler(hostRoutes({ runStep: (r) => this.run(r), cancelJob: (r) => this.cancelJob(r), nodeTypes: (names, actor, scope) => this.listed(names, actor, scope) }))(req);
    return res ?? new Response("not found", { status: 404 });
  }

  /** ListNodeTypes: the names asked for go in the ledger; no names lists every type. The rest as nodeTypes. */
  private async listed(names: string[], actor?: Json, scope?: string): Promise<NodeTypeInfo[]> {
    await this.ledger().typesAsked(names);
    return names.length === 0 ? Object.values(FAKE_TYPES) : this.nodeTypes(names, actor, scope);
  }

  /**
   * In a "makers_" scope, a registry per maker (the actor's `maker`): each has its own "test.made", and only ada has
   * "test.ada_only". Anywhere else, the old one-argument registry, which never looks at the actor or scope.
   */
  async nodeTypes(names: string[], actor?: Json, scope?: string): Promise<NodeTypeInfo[]> {
    await this.ledger().typesCalled(names, actor, scope);
    if (!scope?.startsWith("makers_")) return this.oldNodeTypes(names);
    const maker = actor !== null && typeof actor === "object" && !Array.isArray(actor) ? actor.maker : undefined;
    if (typeof maker !== "string") return [];
    const theirs: Record<string, NodeTypeInfo> = { ...FAKE_TYPES, "test.made": { ...FAKE_TYPES["test.echo"]!, name: "test.made", version: `${maker}-1` } };
    if (maker === "ada") theirs["test.ada_only"] = { ...FAKE_TYPES["test.echo"]!, name: "test.ada_only", version: "1" };
    return names.map((n) => theirs[n]).filter((t): t is NodeTypeInfo => t !== undefined);
  }

  /** A host from before nodeTypes had an actor and scope. */
  async oldNodeTypes(names: string[]): Promise<NodeTypeInfo[]> {
    return names.map((n) => FAKE_TYPES[n]).filter((t): t is NodeTypeInfo => t !== undefined);
  }

  async cancelJob(req: { run: RunId; step: StepId; job: string; key: string }): Promise<void> {
    await this.ledger().cancelled(req.key, req.job);
  }

  async run(req: StepRequest): Promise<StepResult> {
    const ledger = this.ledger();
    await ledger.call({
      key: req.key, run: req.run, step: req.step, type: req.node.type, attempt: req.attempt,
      resumed: req.resume !== undefined, at: Date.now(), traceparent: req.trace?.traceparent ?? "", tracestate: req.trace?.tracestate ?? "",
    });
    const input = req.input;
    switch (req.node.type) {
      case "test.echo":
      case "test.made":
      case "test.ada_only":
      case "test.limited":
        if (input.ms) await sleep(Number(input.ms)); // a step that takes a while: tests that watch a run mid-way
        await ledger.effect(req.key);
        return { done: { outputs: { value: input.value ?? null } } };
      case "test.add":
        await ledger.effect(req.key);
        return { done: { outputs: { sum: Number(input.a ?? 0) + Number(input.b ?? 0) } } };
      case "test.slow": {
        // Blocks until the test opens this step's gate: the window in which a test kills the run.
        while (!(await ledger.isOpen(req.key))) {
          if (Date.now() > req.deadline) return { failed: { message: "gate never opened" } };
          await sleep(5);
        }
        await ledger.effect(req.key);
        return { done: { outputs: { value: input.value ?? null } } };
      }
      case "test.flaky":
        if (req.attempt <= Number(input.failTimes ?? 0)) return { failed: { message: `attempt ${req.attempt} failed` } };
        await ledger.effect(req.key);
        return { done: { outputs: { attempts: req.attempt } } };
      case "test.ask": {
        const r = req.resume;
        if (!r) return { wait: { on: "answer", match: { name: "answer", where: { step: req.step } }, timeout: String(input.timeout ?? "1h") } };
        if ("timedOut" in r) return { done: { port: "timeout" } };
        await ledger.effect(req.key);
        return { done: { outputs: { answer: (r.signal.payload as { [k: string]: Json } | undefined)?.text ?? null } } };
      }
      case "test.sleep":
        return { wait: { on: "time", until: Date.now() + Number(input.ms ?? 0) } };
      case "test.job": {
        const r = req.resume;
        if (!r) return { wait: { on: "job", job: `job-${req.step}`, match: { name: "job.done", where: { job: `job-${req.step}` } }, timeout: "1h" } };
        if ("timedOut" in r) return { failed: { message: "job timed out", retryable: false } };
        return { done: { outputs: { result: (r.signal.payload ?? null) as Json } } };
      }
    }
    return { failed: { message: `fake host has no ${req.node.type}`, retryable: false } };
  }
}
