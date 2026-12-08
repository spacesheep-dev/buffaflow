// The Rust core as wasm, in Node: the 37 goldens byte for byte, and with --bench, bench/run.ts's scenarios.
//   cargo build --offline --profile wasm --target wasm32-unknown-unknown -p buffaflow-wasm [--features bench]
//   node crates/wasm.mjs [--bench] [--module path.wasm]
// --bench needs the module built with `--features bench`; each sample is one call into the module, timed here.
import { readFileSync, readdirSync } from "node:fs";

const root = new URL("..", import.meta.url).pathname;
const at = process.argv.indexOf("--module");
const file = at > 0 ? process.argv[at + 1] : `${root}crates/target/wasm32-unknown-unknown/wasm/buffaflow_wasm.wasm`;
const core = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(file)), {}).exports;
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

const names = readdirSync(`${root}testdata/golden`).filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -6)).sort();
let same = 0;
for (const name of names) {
  const load = (path) => JSON.parse(readFileSync(`${root}testdata/graphs/${path}`, "utf8"));
  const { journal, error } = job({ kind: "fixture", name, graph: load(`${name}.json`), host: load(`${name}.host.json`) });
  if (journal === readFileSync(`${root}testdata/golden/${name}.jsonl`, "utf8")) same++;
  else console.log(`${name}: ${error ?? "its journal differs"}`);
}
console.log(`goldens through wasm: ${same}/${names.length} byte for byte`);
if (same !== names.length || names.length < 37) process.exit(1);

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
