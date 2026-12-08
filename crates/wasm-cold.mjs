// What a new isolate pays before its first run answers: the module compiled, instantiated, and a first 10-step run
// through `call`; then the same run again, and a tenth time. Every sample is a new Node process, so nothing is warm.
// The TypeScript engine's first runs stand beside it (its import is not timed: here it is read as source, in a
// Worker it is one minified file).
//   node crates/wasm-cold.mjs [--module a.wasm --module b.wasm ...] [--n 15]
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const root = new URL("..", import.meta.url).pathname;
const args = process.argv.slice(2);
const T0 = Date.UTC(2026, 11, 7);

if (args[0] === "--child") {
  const { BENCH_TYPES, linearGraph } = await import("../bench/graphs.ts");
  const graph = linearGraph(10);
  const out = {};
  const timed = (name, f) => {
    const t = performance.now();
    const v = f();
    out[name] = performance.now() - t;
    return v;
  };
  if (args[1] === "wasm") {
    const { instantiate } = await import("./buffaflow-wasm/glue.mjs");
    const bytes = readFileSync(args[2]);
    const module = timed("compile", () => new WebAssembly.Module(bytes));
    const core = timed("instantiate", () => instantiate(module));
    // COLD_CALLS=1: each call of the first run with its time, to see which one pays.
    const calls = process.env.COLD_CALLS ? [] : undefined;
    const wasm = {
      call(io, request) {
        const t = performance.now();
        const answer = core.call(io, request);
        if (calls && calls.length < 16) calls.push(`${request.op} ${(performance.now() - t).toFixed(2)}`);
        if (process.env.COLD_PHASES) console.error(`PHASE after_${request.op}_${calls?.length ?? ""}`);
        return answer;
      },
    };
    let n = 0;
    const run = () => {
      const id = `run_${String(++n).padStart(26, "0")}`;
      const store = { lines: [], index: undefined };
      const io = {
        now: () => T0,
        random: (b) => b.fill(7),
        nodeType: (name) => BENCH_TYPES[name],
        append(_run, lines, expect) {
          if (store.lines.length !== expect) return -(store.lines.length + 1);
          for (const line of lines.split("\n")) store.lines.push(line);
          return store.lines.length;
        },
        readLines: (_run, after, limit) => store.lines.slice(after, limit ? after + limit : undefined).join("\n"),
        lastSeq: () => store.lines.length,
        putIndex: (row) => void (store.index = row),
        getIndex: () => store.index,
        putBlob: () => {},
        getBlob: () => undefined,
      };
      const handle = wasm.call(io, { op: "new", run: id, options: { limited: [] } }).result.handle;
      let answer = wasm.call(io, { op: "start", handle, req: { scope: "bench", workflow: "bench", graph, input: {} } });
      while (answer.needs) {
        if (answer.error) throw new Error(answer.error.message);
        answer = wasm.call(io, { op: "answer", handle, answers: answer.needs.map((need) => ({ id: need.id, result: { done: { outputs: { n: need.request.input.n ?? 0 } } } })) });
      }
      if (JSON.parse(store.index).status !== "done") throw new Error("the run is not done");
      wasm.call(io, { op: "drop", handle });
    };
    timed("first", run);
    timed("second", run);
    for (let i = 0; i < 7; i++) run();
    timed("tenth", run);
    if (calls) out.calls = calls.join(", ");
  } else {
    const ts = await import("../packages/core/src/index.ts");
    const { BenchHost, CountingIds, RecordingTimer, StepClock } = await import("../bench/doubles.ts");
    const run = async () => {
      const backend = ts.createMemoryBackend({ clock: new StepClock() });
      const engine = ts.createEngine({ store: backend.store, lock: backend.lock, timer: new RecordingTimer(), clock: backend.clock, host: new BenchHost(), ids: new CountingIds() });
      const { run } = await engine.start({ scope: "bench", workflow: "bench", graph, input: {} });
      await engine.settled(run);
      if ((await backend.store.getIndex(run)).status !== "done") throw new Error("the run is not done");
    };
    const timedAsync = async (name) => {
      const t = performance.now();
      await run();
      out[name] = performance.now() - t;
    };
    await timedAsync("first");
    await timedAsync("second");
    for (let i = 0; i < 7; i++) await run();
    await timedAsync("tenth");
  }
  console.log(JSON.stringify(out));
  process.exit(0);
}

const modules = args.flatMap((a, i) => (a === "--module" ? [args[i + 1]] : []));
if (!modules.length) modules.push(`${root}crates/target/wasm32-unknown-unknown/wasm/buffaflow_wasm.wasm`);
const n = Number(args[args.indexOf("--n") + 1]) || 15;
const subjects = [...modules.map((m) => ({ name: m, argv: ["wasm", m] })), { name: "TypeScript engine", argv: ["ts"] }];
const samples = subjects.map(() => []);
for (let i = 0; i < n; i++) {
  subjects.forEach((s, at) => {
    const child = spawnSync(process.execPath, [new URL(import.meta.url).pathname, "--child", ...s.argv], { encoding: "utf8" });
    if (child.status !== 0) throw new Error(child.stderr);
    samples[at].push(JSON.parse(child.stdout.trim().split("\n").pop()));
  });
}
const median = (list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)];
const ms = (v) => (v === undefined ? "" : v.toFixed(2));
console.log(`| Subject | Bytes | gzip -9 | Compile | Instantiate | First 10-step run | Second | Tenth | To the first run's end |`);
console.log(`|---|---|---|---|---|---|---|---|---|`);
subjects.forEach((s, at) => {
  const of = (key) => (samples[at][0][key] === undefined ? undefined : median(samples[at].map((x) => x[key])));
  const size = s.argv[0] === "wasm" ? readFileSync(s.argv[1]) : undefined;
  const total = s.argv[0] === "wasm" ? median(samples[at].map((x) => x.compile + x.instantiate + x.first)) : of("first");
  console.log(`| ${s.name} | ${size?.length ?? ""} | ${size ? gzipSync(size, { level: 9 }).length : ""} | ${ms(of("compile"))} | ${ms(of("instantiate"))} | ${ms(of("first"))} | ${ms(of("second"))} | ${ms(of("tenth"))} | ${ms(total)} |`);
});
console.log(`medians of ${n} new processes each, ms`);
