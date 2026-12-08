// The Rust core as wasm, in Node.
//   cargo build --offline --profile wasm --target wasm32-unknown-unknown -p buffaflow-wasm --features probe
//   node crates/wasm.mjs [--bench] [--module path.wasm]
// What it holds the module to:
// - the goldens byte for byte through the Worker's API (buffaflow-wasm/README.md): `call`, with a store, a clock, a
//   canned host and a limiter here in JS, every step, limiter slot and shared-state read answered as a need;
// - with the `probe` feature (`job`: a fixture on the memory backend inside the module): the goldens that way too,
//   and every fixture under limits that refuse part way, the API's journal against the probe's, and again with the
//   handle dropped each time a call is left open;
// - with --bench (a module built with `--features bench`): bench/run.ts's scenarios, each sample one call.
import { readFileSync, readdirSync } from "node:fs";
import { instantiate } from "./buffaflow-wasm/glue.mjs";

const root = new URL("..", import.meta.url).pathname;
const at = process.argv.indexOf("--module");
const file = at > 0 ? process.argv[at + 1] : `${root}crates/target/wasm32-unknown-unknown/wasm/buffaflow_wasm.wasm`;
const wasm = instantiate(new WebAssembly.Module(readFileSync(file)));
const core = wasm.exports;
const text = { enc: new TextEncoder(), dec: new TextDecoder() };

/** JSON in, JSON out: the job is written into the module's memory and the answer is read back out of it. */
function job(input) {
  const bytes = text.enc.encode(JSON.stringify(input));
  const ptr = core.alloc(bytes.length);
  new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);
  const answer = core.job(ptr, bytes.length);
  const [out, len] = [Number(answer >> 32n), Number(answer & 0xffffffffn)];
  const result = JSON.parse(text.dec.decode(new Uint8Array(core.memory.buffer, out, len)));
  core.free(out, len);
  return result;
}

// ---------- a fixture through the API: what buffaflow-core's testing.rs does, with the engine behind `call` ----------

const T0 = 1767225600000;
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const exec = (names) => names.map((name) => ({ name, execution: true }));
const DURATION = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const durationMs = (d) => {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(d);
  if (!m) throw new Error(`bad duration ${d}`);
  return Number(m[1]) * DURATION[m[2]];
};

/** testing.rs's test_node_type. */
function testNodeType(extra, name) {
  const t = extra?.[name];
  if (t) return { name, kind: t.kind ?? "action", inputs: t.inputs ?? exec(["run"]), outputs: t.outputs ?? exec(["then", "failed", "timeout"]), ...(t.timeout ? { timeout: t.timeout } : {}), ...(t.version ? { version: t.version } : {}) };
  const ty = (kind, inputs, outputs) => ({ name, kind, inputs: exec(inputs), outputs: exec(outputs) });
  if (name === "test.event") return ty("event", [], ["then"]);
  if (name === "test.action") return ty("action", ["run"], ["then", "failed", "timeout"]);
  if (name === "test.approval") return ty("action", ["run"], ["then", "failed", "timeout", "yes", "no"]);
  if (name === "test.value") return ty("value", [], []);
  return undefined;
}

/** testing.rs's CannedHost: answers by step id, node id or node type; undefined: it hangs. */
function cannedHost(file) {
  const [used, given] = [new Map(), new Map()];
  return (req) => {
    const steps = isObject(file.steps) ? file.steps : undefined;
    const names = [req.step, typeof req.node?.id === "string" ? req.node.id : "", typeof req.node?.type === "string" ? req.node.type : ""];
    const key = names.find((k) => steps && Object.hasOwn(steps, k));
    const call = `${req.key}#${req.attempt}#${req.resume ? JSON.stringify(req.resume) : ""}`;
    if (!given.has(call)) {
      let answer;
      if (key !== undefined) {
        const v = steps[key];
        if (Array.isArray(v)) {
          const n = used.get(key) ?? 0;
          used.set(key, n + 1);
          answer = n >= v.length && req.resume ? undefined : v[Math.min(n, v.length - 1)];
        } else answer = req.resume && isObject(v) && v.wait !== undefined ? undefined : v;
      }
      given.set(call, answer);
    }
    const answer = given.get(call);
    if (answer === undefined) {
      if (req.resume?.signal) {
        const p = req.resume.signal.payload ?? null;
        const done = { outputs: isObject(p) ? p : { value: p } };
        if (typeof p?.port === "string") done.port = p.port;
        return { done };
      }
      return req.resume ? { done: { port: "timeout" } } : { done: {} };
    }
    if (isObject(answer) && answer.echo !== undefined) return { done: { outputs: req.input } };
    if (isObject(answer) && answer.throw !== undefined) return { failed: { message: answer.throw, retryable: true } };
    if (isObject(answer) && answer.hang !== undefined) return undefined;
    return answer;
  };
}

/** memory.rs's MemoryLimiter, asked for several slots at once: the first so many, then the refusal's time. */
function memoryLimiter(limits, clock) {
  const state = new Map();
  const one = (scope, type) => {
    const limit = limits[type] ?? limits["*"];
    if (!limit) return undefined;
    const s = state.get(`${scope}\n${type}`) ?? { active: 0, starts: [] };
    state.set(`${scope}\n${type}`, s);
    const now = clock.now;
    s.starts = s.starts.filter((t) => t > now - 60_000);
    if (typeof limit.perMinute === "number" && s.starts.length >= limit.perMinute) return (s.starts[s.starts.length - limit.perMinute] ?? now) + 60_000;
    if (typeof limit.concurrent === "number" && s.active >= limit.concurrent) return now + 1000;
    s.active++;
    s.starts.push(now);
    return undefined;
  };
  return {
    acquireMany(scope, type, count) {
      for (let granted = 0; granted < count; granted++) {
        const retryAt = one(scope, type);
        if (retryAt !== undefined) return { granted, retryAt };
      }
      return { granted: count };
    },
    release(scope, type) {
      const s = state.get(`${scope}\n${type}`);
      if (s) s.active = Math.max(0, s.active - 1);
    },
  };
}

/**
 * One test graph to the end of its script, through `call`. `dropOpen`: each time a call is left open, the handle is
 * dropped (an isolate that died) and the call is made again on a new one. Returns the journal as export gives it.
 */
function runFixture(name, graph, file, { dropOpen = false, shared, trace, rootTrace = false, failAppends = 0 } = {}) {
  const run = "run_" + "1".padStart(26, "0");
  const clock = { now: T0 };
  const store = { lines: [], index: undefined, blobs: new Map(), shared: new Map(Object.entries(shared ?? {})) };
  const host = cannedHost(file);
  const limiter = file.limits ? memoryLimiter(file.limits, clock) : undefined;
  let timer;
  const seen = { opens: 0, refused: 0, sharedReads: 0, cancels: [], stepTraces: [], failures: [], calls: 0, pendingSaid: 0, pendingFirst: 0, pendingWrong: [] };
  let seed = 1;
  const io = {
    now: () => clock.now,
    random: (bytes) => bytes.forEach((_, i) => (bytes[i] = (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 16)),
    nodeType: (type) => testNodeType(file.nodeTypes, type),
    append(_run, lines, expect) {
      if (failAppends-- > 0) throw new Error("the store is down");
      if (store.lines.length !== expect) return -(store.lines.length + 1);
      store.lines.push(...lines.split("\n"));
      return store.lines.length;
    },
    readLines: (_run, after, limit) => store.lines.slice(after, limit ? after + limit : undefined).join("\n"),
    lastSeq: () => store.lines.length,
    putIndex: (row) => void (store.index = row),
    getIndex: () => store.index,
    putBlob: (ref, bytes) => void store.blobs.set(ref, bytes.slice()),
    getBlob: (ref) => store.blobs.get(ref),
  };
  const options = { limited: limiter ? ["*"] : [], trace: rootTrace };
  // What a caller knows of the handle's waiting needs with `pending` said only when it must be: the last one said,
  // less the needs it answered since, plus the needs it was given. After every call it is what the `pending` op says.
  let waiting = new Set();
  let first = false; // the next answer is a new handle's first: it always says `pending`
  const call = (request) => {
    const answer = wasm.call(io, request);
    if (request.op === "new" || request.op === "drop") [waiting, first] = [new Set(), request.op === "new"];
    else {
      seen.calls++;
      if (first) {
        seen.pendingFirst++;
        if (!answer.pending) seen.pendingWrong.push(`${request.op}: a new handle's first answer has no pending`);
        else waiting = new Set(answer.pending.needs);
        first = false;
      } else if (answer.pending) (seen.pendingSaid++, (waiting = new Set(answer.pending.needs)));
      else {
        for (const a of request.answers ?? []) waiting.delete(a.id);
        for (const n of answer.needs ?? []) waiting.add(n.id);
      }
      const asked = wasm.call(io, { op: "pending", handle: request.handle });
      const real = asked.pending?.needs;
      if (!real || !Array.isArray(asked.pending.held) || [...real].sort().join() !== [...waiting].sort().join()) seen.pendingWrong.push(`${request.op}: worked out [${[...waiting]}], is [${real}]`);
    }
    if (process.env.WASM_TRACE === name) console.error( // WASM_TRACE=<fixture>: its calls and answers
      JSON.stringify(request).slice(0, 160), "->", JSON.stringify(answer).slice(0, 700));
    return answer;
  };
  const open = () => call({ op: "new", run, options }).result.handle;
  let handle = open();
  /** A change op and everything it leads to: its effects done and its needs answered, until nothing answers at once. */
  const change = (request) => {
    let answer = call({ ...request, handle });
    let dropped = false; // once a change: before the limiter is asked, so no slot is lost with the handle
    let made = request; // the op the open call is: made again on a new handle when this one is dropped
    for (let guard = 0; guard < 100_000; guard++) {
      const e = answer.effects ?? {};
      if (e.timer) timer = e.timer.clear ? undefined : e.timer.at;
      for (const r of e.releases ?? []) limiter.release(r.scope, r.type);
      for (const s of e.sharedState ?? []) store.shared.set(s.field, s.value);
      seen.cancels.push(...(e.cancelJobs ?? []));
      if (answer.error) throw Object.assign(new Error(`${name}: ${made.op}: ${answer.error.message}`), { code: answer.error.code });
      const needs = answer.needs ?? [];
      if (answer.open) {
        seen.opens++;
        if (dropOpen && !dropped) {
          // The isolate died with the call open: nothing of it was written. A change op is made again by its caller;
          // a step's answer is gone with its need, and the wake asks the host again.
          call({ op: "drop", handle });
          handle = open();
          made = made.op === "answer" ? { op: "wake" } : made;
          [dropped, answer] = [true, call({ ...made, handle })];
          continue;
        }
        const answers = needs.map((n) => {
          if (n.kind === "shared_state") return (seen.sharedReads++, { id: n.id, result: Object.fromEntries(store.shared) });
          const result = limiter.acquireMany(n.scope, n.type, n.count);
          if (result.granted < n.count) seen.refused++;
          return { id: n.id, result };
        });
        answer = call({ op: "answer", handle, answers });
        continue;
      }
      const answers = needs.flatMap((n) => {
        seen.stepTraces.push(n.request.trace);
        const result = host(n.request);
        return result === undefined ? [] : [{ id: n.id, result }];
      });
      if (answers.length === 0) return answer;
      [made, answer] = [{ op: "answer", answers }, call({ op: "answer", handle, answers })];
    }
    throw new Error(`${name}: a call never settled`);
  };
  const fire = (until) => {
    for (let guard = 0; guard < 100_000 && timer !== undefined && timer <= until; guard++) {
      clock.now = Math.max(clock.now, timer);
      timer = undefined;
      change({ op: "wake" });
    }
  };
  const scope = typeof file.scope === "string" ? file.scope : "space_test";
  const req = { scope, workflow: typeof file.workflow === "string" ? file.workflow : name, graph, input: file.input ?? {} };
  if (typeof file.startKey === "string") req.startKey = file.startKey;
  if (file.actor !== undefined) req.actor = file.actor;
  for (;;) {
    try {
      change({ op: "start", req, ...(trace ? { trace } : {}) });
      break;
    } catch (e) {
      // A store that threw failed the call and kept nothing of it: the caller starts again.
      if (e.code !== "internal" || seen.failures.length > 5) throw e;
      seen.failures.push(e.message);
    }
  }
  for (const item of Array.isArray(file.script) ? file.script : []) {
    if (item.signal !== undefined) change({ op: "signal", signal: item.signal });
    else if (item.advance !== undefined) {
      const target = clock.now + durationMs(item.advance);
      fire(target);
      clock.now = Math.max(clock.now, target);
    } else if (typeof item.cancel === "string") change({ op: "cancel", reason: item.cancel });
    else if (typeof item.retryStep === "string") change({ op: "retry", step: item.retryStep });
    else if (typeof item.resetToNode === "string") change({ op: "reset", node: item.resetToNode });
    else if (item.restart !== undefined) {
      call({ op: "drop", handle });
      handle = open();
      change({ op: "wake" });
    } else if (item.wake !== undefined) change({ op: "wake" });
  }
  fire(Infinity);
  let [journal, after] = ["", 0];
  for (;;) {
    const page = call({ op: "export", handle, after, limit: 7 }).result;
    journal += page.text;
    after = page.last;
    if (page.done) break;
  }
  const view = call({ op: "get_run", handle }).result;
  const rebuilt = call({ op: "index_row", handle }).result;
  call({ op: "drop", handle });
  if (seen.pendingWrong.length) throw new Error(`${name}: pending: ${seen.pendingWrong[0]}`);
  return { journal, seen, store, view, rebuilt };
}

const names = readdirSync(`${root}testdata/golden`).filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -6)).sort();
const load = (path) => JSON.parse(readFileSync(`${root}testdata/graphs/${path}`, "utf8"));
const golden = (name) => readFileSync(`${root}testdata/golden/${name}.jsonl`, "utf8");
let failed = false;
const report = (what, same, of, least = 1) => {
  console.log(`${what}: ${same}/${of}`);
  if (same !== of || of < least) failed = true;
};
const tried = (name, f) => {
  try {
    return f();
  } catch (e) {
    console.log(`${name}: ${e.message}`);
    return false;
  }
};

let same = 0;
const pending = { calls: 0, said: 0, first: 0, by: [] };
for (const name of names) {
  same += tried(name, () => {
    const got = runFixture(name, load(`${name}.json`), load(`${name}.host.json`));
    pending.calls += got.seen.calls;
    pending.said += got.seen.pendingSaid;
    pending.first += got.seen.pendingFirst;
    if (got.seen.pendingSaid) pending.by.push(name);
    if (got.journal !== golden(name)) return (console.log(`${name}: its journal through the API differs`), false);
    // The stored index row is the one the journal alone gives, and the view's.
    if (got.store.index !== JSON.stringify(got.rebuilt) || JSON.stringify(got.view.index) !== got.store.index) return (console.log(`${name}: its index row differs`), false);
    return true;
  });
}
report("goldens through the API, byte for byte", same, names.length, 37);
// `pending` is said on a handle's first answer, and after it only when a need went without its answer: a few
// fixtures (a step timed out, cancelled, reset).
console.log(`pending said in ${pending.first} first answers (one a handle) and ${pending.said} of the ${pending.calls - pending.first} after them (${pending.by.join(", ")})`);
if (pending.first < names.length || pending.said === 0 || pending.said * 4 > pending.calls) failed = true;

if (core.job) {
  same = 0;
  for (const name of names) {
    const { journal, error } = job({ kind: "fixture", name, graph: load(`${name}.json`), host: load(`${name}.host.json`) });
    if (journal === golden(name)) same++;
    else console.log(`${name}: ${error ?? "its journal differs"}`);
  }
  report("goldens through the probe, byte for byte", same, names.length, 37);

  // Limits that refuse part way: the API (slots asked after the call, by type, several at once) against the limiter
  // at hand inside the module (asked slot by slot).
  const LIMITS = [{ "*": { concurrent: 1 } }, { "*": { concurrent: 2 } }, { "*": { perMinute: 2 } }, { "*": { perMinute: 3, concurrent: 2 } }, { "test.action": { concurrent: 1 }, "*": { perMinute: 2 } }, { "*": { concurrent: 1000 } }];
  for (const dropOpen of [false, true]) {
    let [runs, opens, refused] = [0, 0, 0];
    same = 0;
    for (const name of names) {
      for (const limits of LIMITS) {
        const [graph, host] = [load(`${name}.json`), { ...load(`${name}.host.json`), limits }];
        const want = job({ kind: "fixture", name, graph, host });
        runs++;
        same += tried(name, () => {
          const got = runFixture(name, graph, host, { dropOpen });
          [opens, refused] = [opens + got.seen.opens, refused + got.seen.refused];
          if (got.journal === want.journal) return true;
          console.log(`${name} under ${JSON.stringify(limits)}${dropOpen ? ", handle dropped when open" : ""}: its journal differs`);
          return false;
        });
      }
    }
    report(`fixtures under limits${dropOpen ? ", the handle dropped at each open call" : ""} (${opens} open calls, ${refused} asks refused part way), API against the limiter at hand`, same, runs);
  }
}

// ---------- what no golden has: shared state, a trace, a store that throws ----------
{
  const check = (what, ok) => {
    console.log(`${what}: ${ok ? "ok" : "FAILED"}`);
    if (!ok) failed = true;
  };
  const entries = (journal) => journal.trim().split("\n").slice(1).map((l) => JSON.parse(l));
  // Shared state is read under an await in a Worker: a need, and the start is made again with it, at the same time.
  const graph = load("state_fields.json");
  const host = load("state_fields.host.json");
  const every = { ...graph, state: graph.state.map((f) => ({ ...f, scope: "GRAPH_STATE_SCOPE_EVERY_RUN" })) };
  for (const limits of [undefined, { "*": { concurrent: 1 } }]) {
    tried("shared state", () => {
      const got = runFixture("state_fields", every, { ...host, ...(limits ? { limits } : {}) }, { shared: { runs: 5 } });
      const es = entries(got.journal);
      const ok = got.seen.sharedReads === 1 && es[1].type === "state_set" && es[1].field === "runs" && es[1].value === 5 && es.find((e) => e.step === "count" && e.type === "step_started").input.before === 5 && got.store.shared.get("runs") === es.findLast((e) => e.type === "state_set" && e.field === "runs").value && es.at(-1).status === "done";
      check(`shared state asked once, read into the run and written back${limits ? ", under a limit" : ""}`, ok);
    });
  }
  // The run's trace: a span of the caller's when start has one, a new one when the handle says so, else none.
  const [linear, linearHost] = [load("linear.json"), load("linear.host.json")];
  const parent = { traceparent: `00-${"ab".repeat(16)}-${"cd".repeat(8)}-01`, tracestate: "k=v" };
  tried("trace", () => {
    const got = runFixture("linear", linear, linearHost, { trace: parent });
    const first = entries(got.journal)[0].trace;
    const spans = [first, ...got.seen.stepTraces].map((t) => t?.traceparent?.split("-") ?? []);
    check("a start's trace is the run's and every step's, each with a span of its own", spans.length > 1 && spans.every((p) => p[0] === "00" && p[1] === "ab".repeat(16) && p[3] === "01" && /^[0-9a-f]{16}$/.test(p[2])) && new Set(spans.map((p) => p[2])).size === spans.length && !spans.some((p) => p[2] === "cd".repeat(8)) && first.tracestate === "k=v" && got.seen.stepTraces.every((t) => t.tracestate === "k=v"));
    const root = runFixture("linear", linear, linearHost, { rootTrace: true });
    const made = entries(root.journal)[0].trace?.traceparent ?? "";
    check("a handle told to trace starts a new sampled trace", /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/.test(made) && root.seen.stepTraces.every((t) => t.traceparent.split("-")[1] === made.split("-")[1]));
    const none = runFixture("linear", linear, linearHost);
    check("no trace asked, none written", none.journal === golden("linear") && none.seen.stepTraces.every((t) => t === undefined));
  });
  // An import that throws fails the call and keeps nothing: the same call again gives the golden journal.
  tried("store failure", () => {
    const got = runFixture("linear", linear, linearHost, { failAppends: 2 });
    check("a store that throws fails the call as internal, and the call made again carries on", got.seen.failures.length === 2 && got.journal === golden("linear"));
  });
  // The ops with no handle.
  const types = ["test.event", "test.action"].map((n) => testNodeType(undefined, n));
  const problems = wasm.call(undefined, { op: "check", graph: linear, types }).result.problems;
  const broken = wasm.call(undefined, { op: "check", graph: { nodes: [{ id: "a", type: "nope" }], wires: [] }, types }).result.problems;
  const timeouts = wasm.call(undefined, { op: "timeouts", graph: every, types }).result;
  const flow = wasm.call(undefined, { op: "flow_node_types" }).result;
  check("check, timeouts and flow_node_types answer without a handle", problems.length === 0 && broken.length > 0 && timeouts.nodes.count.type === "test.action" && timeouts.nodes.count.timeoutMs > 0 && timeouts.sharedFields.includes("runs") && flow.some((t) => t.name === "flow.for_each"));
  check("bad input is an answer, not a trap", wasm.call(undefined, { op: "wake", handle: 99 }).error.code === "invalid" && wasm.call(undefined, { op: "nope" }).error.code === "invalid");
}
if (failed) process.exit(1);

if (process.argv.includes("--bench")) {
  const row = (metric, ms, note) => {
    ms.sort((a, b) => a - b);
    const q = (p) => ms[Math.min(ms.length, Math.max(1, Math.ceil(ms.length * p))) - 1];
    console.log(JSON.stringify({ metric, min: ms[0], median: q(0.5), p95: q(0.95), n: ms.length, note }));
  };
  const bench = (what, scenario) => {
    const answer = job({ kind: "bench", do: what, scenario });
    if (answer.error) throw new Error(`${what} ${scenario ?? ""}: ${answer.error}`);
    return answer;
  };
  const timed = (what, want) => {
    const t = performance.now();
    const answer = bench(what);
    const ms = performance.now() - t;
    if (answer.status !== want) throw new Error(`${what}: the run is ${answer.status}, not ${want}`);
    return [ms, answer];
  };
  for (const [label, scenario, n] of [["linear 1,000", "linear", 30], ["for_each 10,000", "for_each", 15], ["for_each 10,000, concurrency 100", "for_each_100", 15]]) {
    const run = () => (bench("prepare", scenario), timed("start", "done"));
    const [, warm] = run();
    row(`${label}: run time`, Array.from({ length: n }, () => run()[0]), `${warm.entries} entries`);
  }
  bench("prepare", "parked");
  const { entries } = timed("start", "waiting")[1];
  const wake = () => {
    const [ms, answer] = timed("wake", "waiting");
    bench("rest");
    if (answer.entries !== entries) throw new Error("a wake of a parked run wrote entries");
    return ms;
  };
  row(`resume ${entries}-entry run: new engine, wake`, Array.from({ length: 31 }, wake).slice(1), `${entries} entries`);
}
