// `buffaflow replay run.jsonl`: rebuild a run from its journal in memory and check the engine writes the same one.
// The host answers each step as the journal says it did, the clock reads each entry's time, and the run is driven by
// the same outside calls (signals, wakes, cancel, retry, reset) in the same order.
import { existsSync, readFileSync } from "node:fs";
import { openSqlite } from "@buffaflow/store-sqlite";
import { JOURNAL_FORMAT, testNodeTypes, type BlobRef, type Json, type NodeTypeInfo, type Graph, type JournalEntry, type RunId, type StepRequest, type StepResult } from "@buffaflow/core";
import { openEnv, type Env } from "./env.ts";
import { LocalHost, type Fixtures } from "./host.ts";
import { readJsonFile, type Io } from "./main.ts";
import { brief } from "./print.ts";
import { flag, need, UsageError, type Parsed } from "./util.ts";

export interface Journal {
  run: RunId;
  format: number;
  entries: JournalEntry[];
}

export function parseJournal(text: string): Journal {
  const lines = text.split("\n").filter((l) => l.trim());
  if (lines.length === 0) throw new UsageError("the journal is empty");
  const parse = (line: string, n: number) => {
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch (e) {
      throw new UsageError(`line ${n} isn't JSON: ${(e as Error).message}`);
    }
  };
  const head = parse(lines[0]!, 1);
  if (typeof head.format !== "number" || typeof head.run !== "string") throw new UsageError('line 1 must be {"format":1,"run":"…"}: is this an export?');
  if (head.format > JOURNAL_FORMAT) throw new UsageError(`journal format ${head.format} is newer than this engine's ${JOURNAL_FORMAT}`);
  const entries = lines.slice(1).map((l, i) => parse(l, i + 2) as unknown as JournalEntry);
  const first = entries[0];
  if (!first || first.type !== "run_started") throw new UsageError("the journal's first entry must be run_started");
  return { run: head.run, format: head.format, entries };
}

const isBlob = (v: unknown) => !!v && typeof v === "object" && typeof (v as { blob?: unknown }).blob === "string";

/** What the host answered, step by step, read back from a journal. */
export class ReplayHost extends LocalHost {
  private answers = new Map<string, StepResult[]>();
  /** Set: each call's answer is held here until the journal's next entry is that step's (see `replay`). */
  held: { step: string; give: () => void }[] | undefined;
  private seen: Record<string, string>;
  private given: (name: string) => NodeTypeInfo | undefined;
  private required = new Map<string, Set<string>>();

  /**
   * `entries` with blobs read back; `seen` the run_started's node types (a type not in it was unknown then);
   * `types` the node types a host file names (as the core's canned host takes them).
   */
  constructor(entries: JournalEntry[], graph: Graph, seen: Record<string, string>, types?: Record<string, Partial<NodeTypeInfo>>) {
    super();
    this.seen = seen;
    this.given = testNodeTypes(types);
    this.learn(graph);
    const nodeOf = new Map<string, string>();
    const isFlow = (step: string) => (graph.nodes.find((n) => n.id === nodeOf.get(step))?.type ?? "").startsWith("flow.");
    const asked = new Set<string>();
    const push = (step: string, result: StepResult, _at: number) => {
      let list = this.answers.get(step);
      if (!list) this.answers.set(step, (list = []));
      list.push(result);
    };
    const typeOf = (step: string) => graph.nodes.find((n) => n.id === nodeOf.get(step))?.type ?? "";
    for (const e of entries) {
      if (e.type === "step_started") nodeOf.set(e.step, e.node);
      if (!("step" in e) || isFlow(e.step)) continue;
      switch (e.type) {
        case "step_started":
          asked.delete(e.step); // a new attempt (a person answered "retry"): the host answers it
          break;
        case "step_done":
          if (asked.delete(e.step)) break; // settled by a person's answer, not the host
          if (isBlob(e.outputs)) throw new UsageError(`step ${e.step}'s outputs are a blob: replay needs --db <the runs file> to read it`);
          push(e.step, { done: e.port ? { outputs: e.outputs as Record<string, never>, port: e.port } : { outputs: e.outputs as Record<string, never> } }, e.at);
          break;
        case "step_waiting":
          if (asked.has(e.step)) break; // the engine's own wait for an answer
          push(e.step, { wait: e.wait }, e.at);
          break;
        case "step_failed": {
          if (e.attempt === 0) {
            // Failed before any host call. "missing input <port>" says its type requires that port.
            const m = /^missing input (\S+)$/.exec(e.message);
            const type = typeOf(e.step) || graph.nodes.find((n) => n.id === e.step.replace(/^.*\./, "").replace(/\[\d+\]$/, ""))?.type;
            if (m && type) (this.required.get(type) ?? this.required.set(type, new Set()).get(type)!).add(m[1]!);
            break;
          }
          const t = e.then;
          if ("ask" in t) {
            asked.add(e.step);
            push(e.step, { failed: { message: e.message, unknownOutcome: true } }, e.at);
          } else {
            asked.delete(e.step);
            push(e.step, { failed: { message: e.message, retryable: "retryAt" in t } }, e.at);
          }
          break;
        }
        case "step_reset":
          asked.delete(e.step);
          break;
      }
    }
  }

  override nodeType(name: string): NodeTypeInfo | undefined {
    if (!Object.prototype.hasOwnProperty.call(this.seen, name)) return undefined;
    const base = this.given(name) ?? super.nodeType(name);
    if (!base) return undefined;
    const required = this.required.get(name);
    const inputs = required
      ? [...base.inputs.map((p) => (required.has(p.name) ? { ...p, required: true } : p)), ...[...required].filter((r) => !base.inputs.some((p) => p.name === r)).map((name) => ({ name, required: true }))]
      : base.inputs;
    const version = this.seen[name] || base.version;
    const info: NodeTypeInfo = { ...base, inputs };
    if (version) info.version = version;
    else delete info.version;
    return info;
  }

  protected async answer(req: StepRequest): Promise<StepResult> {
    const held = this.held;
    if (!held) return this.next(req.step);
    return new Promise((resolve) => held.push({ step: req.step, give: () => resolve(this.next(req.step)) }));
  }

  private next(step: string): StepResult {
    return this.answers.get(step)?.shift() ?? { failed: { message: `replay: the journal has no more answers for ${step}`, retryable: false } };
  }
}

export interface ReplayResult {
  run: RunId;
  expected: number;
  matched: number;
  /** The first entry that differs: expected and what the engine wrote (undefined when it wrote nothing). */
  diff?: { seq: number; expected: JournalEntry | undefined; got: JournalEntry | undefined };
  status: string | undefined;
}

/** JSON equality, key order ignored. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((v, i) => sameJson(v, (b as unknown[])[i]));
  const ka = Object.keys(a as object).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b as object).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

export interface ReplayOptions {
  /** Reads a blob back (from the runs file the journal came from): a journal keeps only big values' refs. */
  blob?: (ref: BlobRef) => Promise<Json>;
  /** A host file's node types and limits, for journals of test graphs that need them. */
  host?: Pick<Fixtures, "nodeTypes"> & { limits?: Record<string, { concurrent?: number; perMinute?: number }> };
}

export async function replay(journal: Journal, opts: ReplayOptions = {}): Promise<ReplayResult> {
  const expected = journal.entries;
  // The host's answers and the run's input, with blobs read back. Comparison stays against the journal as written.
  const resolved = await resolveBlobs(expected, opts.blob);
  const first = resolved[0] as Extract<JournalEntry, { type: "run_started" }>;
  if (isBlob(first.input)) throw new UsageError("the run's input is a blob: replay needs --db <the runs file> to read it");
  // A host in the engine's process answers each step at once; one over HTTP answers later, in any order. The journal
  // doesn't say which it was, so try the first and, when that differs, the second: the closer one counts.
  const atOnce = await attempt(journal, resolved, opts, false);
  if (!atOnce.diff) return atOnce;
  try {
    const later = await attempt(journal, resolved, opts, true);
    return !later.diff || later.matched > atOnce.matched ? later : atOnce;
  } catch {
    return atOnce;
  }
}

async function attempt(journal: Journal, resolved: JournalEntry[], opts: ReplayOptions, later: boolean): Promise<ReplayResult> {
  const expected = journal.entries;
  const first = resolved[0] as Extract<JournalEntry, { type: "run_started" }>;
  const host = new ReplayHost(resolved, first.graph, first.nodeTypes ?? {}, opts.host?.nodeTypes);
  const held: NonNullable<ReplayHost["held"]> | undefined = later ? [] : undefined;
  host.held = held;
  const got: JournalEntry[] = [];
  // The clock reads the time of the entry the engine writes next, so times, deadlines and retry times come out equal.
  let floor = first.at;
  const now = () => (floor = Math.max(floor, expected[got.length]?.at ?? floor));
  const envOpts: Parameters<typeof openEnv>[0] = { clock: { now }, nextRunId: () => journal.run };
  if (opts.host?.limits) envOpts.limits = opts.host.limits;
  const env: Env = await openEnv(envOpts);
  env.onAppend((run, entries) => {
    if (run === journal.run) got.push(...entries);
  });
  // Swap the env's hosts for the replay host: every step of this run goes to it.
  env.hosts.runs.set(journal.run, "replay");
  env.hosts.use("replay", host);

  const nodeOf = new Map<string, string>();
  for (const e of expected) if (e.type === "step_started") nodeOf.set(e.step, e.node);
  const run = journal.run;
  try {
    const req: Parameters<Env["engine"]["start"]>[0] = { scope: first.scope, graph: first.graph };
    if (first.input !== null && first.input !== undefined) req.input = first.input as never;
    if (first.workflow) req.workflow = first.workflow;
    if (first.startKey) req.startKey = first.startKey;
    if (first.actor !== undefined) req.actor = first.actor;
    // Settled, but for the answers held back: the engine has nothing else in flight for the run.
    const quiet = async (): Promise<void> => {
      if (!held) return env.settled(run);
      for (let still = 0; still < 2; ) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        still = env.engine.busy(run) <= held.length ? still + 1 : 0;
      }
    };
    await env.engine.start(req);
    for (;;) {
      await quiet();
      const at = firstDiff(expected, got);
      if (at !== undefined || got.length >= expected.length) break;
      const next = expected[got.length]!;
      const before = got.length;
      const answer = held && (next.type === "step_done" || next.type === "step_failed" || next.type === "step_waiting") ? held.findIndex((h) => h.step === next.step) : -1;
      if (answer >= 0) held!.splice(answer, 1)[0]!.give();
      else if (next.type === "signal_received") await env.engine.signal(run, next.signal);
      else if (next.type === "step_reset") {
        if (next.by === "retry") await env.engine.retryStep(run, next.step, next.actor);
        else await env.engine.resetToNode(run, nodeOf.get(next.step) ?? next.step, next.actor);
      } else if ((next.type === "run_ended" && next.status === "cancelled") || (next.type === "job_cancel_requested" && cancelsNext(expected, got.length))) {
        const end = expected.slice(got.length).find((e) => e.type === "run_ended") as Extract<JournalEntry, { type: "run_ended" }> | undefined;
        await env.engine.cancel(run, end?.reason ?? "cancelled");
      } else await env.engine.wake(run);
      await quiet();
      // Nothing moved and the host still owes an answer: give the oldest, so the diff shows what it leads to.
      if (got.length === before && held?.length) {
        held.shift()!.give();
        await quiet();
      }
      if (got.length === before) break; // nothing moved: the diff below says where
    }
    const view = await env.engine.getRun(run);
    const at = firstDiff(expected, got) ?? (got.length === expected.length ? undefined : Math.min(got.length, expected.length));
    const result: ReplayResult = { run, expected: expected.length, matched: at ?? expected.length, status: view?.index.status };
    if (at !== undefined) result.diff = { seq: at + 1, expected: expected[at], got: got[at] };
    return result;
  } finally {
    for (const h of held?.splice(0) ?? []) h.give(); // nobody waits for them now: let the calls end before closing
    await env.close();
  }
}

async function resolveBlobs(entries: JournalEntry[], blob: ReplayOptions["blob"]): Promise<JournalEntry[]> {
  if (!blob) return entries;
  const read = async (v: unknown) => (isBlob(v) ? blob(v as BlobRef) : v);
  return Promise.all(
    entries.map(async (e) => {
      if (e.type === "run_started" && isBlob(e.input)) return { ...e, input: (await read(e.input)) as Json };
      if (e.type === "step_done" && isBlob(e.outputs)) return { ...e, outputs: (await read(e.outputs)) as Record<string, Json> };
      return e;
    }),
  );
}

/** A job_cancel_requested that a cancel wrote: the entries up to the next run_ended are all cancel requests. */
function cancelsNext(expected: JournalEntry[], from: number): boolean {
  for (let i = from; i < expected.length; i++) {
    const e = expected[i]!;
    if (e.type === "run_ended") return e.status === "cancelled";
    if (e.type !== "job_cancel_requested") return false;
  }
  return false;
}

function firstDiff(expected: JournalEntry[], got: JournalEntry[]): number | undefined {
  const n = Math.min(expected.length, got.length);
  for (let i = 0; i < n; i++) if (!sameJson(expected[i], got[i])) return i;
  return got.length > expected.length ? expected.length : undefined;
}

export async function cmdReplay(args: Parsed, io: Io): Promise<number> {
  const remote = flag(args, "remote");
  const path = need(args, 0, remote === undefined ? "the journal: buffaflow replay <run.jsonl>" : "the run: buffaflow replay <run> --remote <url>");
  let text: string;
  if (remote !== undefined) {
    text = await (await import("./remote.ts")).exportJournal(remote, path);
  } else {
    try {
      text = path === "-" ? readFileSync(0, "utf8") : readFileSync(path, "utf8");
    } catch {
      throw new UsageError(`can't read ${path}`);
    }
  }
  const opts: ReplayOptions = {};
  const hostFile = flag(args, "host");
  if (hostFile) opts.host = readJsonFile<Fixtures>(hostFile, "host file");
  const db = flag(args, "db");
  if (db) {
    if (!existsSync(db)) throw new UsageError(`no runs file ${db}`);
    const store = openSqlite(db).store;
    opts.blob = async (ref) => JSON.parse(new TextDecoder().decode(await store.getBlob(ref))) as Json;
  }
  const r = await replay(parseJournal(text), opts);
  if (args.flags.json) {
    io.out(JSON.stringify(r));
  } else if (!r.diff) {
    io.out(`✓ ${r.run}: the engine wrote the same ${r.expected} entries (run ${r.status})`);
  } else {
    io.out(`✗ ${r.run}: ${r.matched} of ${r.expected} entries match; entry ${r.diff.seq} differs`);
    io.out(`  journal: ${r.diff.expected ? brief(r.diff.expected, 300) : "(nothing)"}`);
    io.out(`  replay:  ${r.diff.got ? brief(r.diff.got, 300) : "(nothing)"}`);
  }
  return r.diff ? 1 : 0;
}
