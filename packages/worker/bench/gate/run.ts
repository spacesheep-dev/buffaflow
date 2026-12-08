// Runs the gate probe (worker.ts) `--reps` times (each a new object) and prints each case's median and spread.
//   node bench/gate/run.ts --base https://buffaflow-gate.<account>.workers.dev [--reps 5] [--n 20]
const arg = (name: string, d?: string) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1]! : d);
const base = arg("base");
if (!base) throw new Error("--base is needed");
const reps = Number(arg("reps", "5")), n = Number(arg("n", "20"));
const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1] ?? NaN;
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? NaN;
const all: Record<string, number[]> = {};
const perRep: Record<string, number[]> = {};
let colo = "";
for (let r = 0; r < reps; r++) {
  const res = await fetch(`${base}/gate?n=${n}`);
  const text = await res.text();
  let j: { colo?: string | null; cases?: Record<string, number[]>; error?: string };
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error(`GET /gate: HTTP ${res.status}, not JSON: ${JSON.stringify(text.slice(0, 200))}`);
  }
  if (!j.cases) throw new Error(`GET /gate: ${j.error ?? text.slice(0, 200)}`);
  colo = j.colo ?? colo;
  for (const [k, xs] of Object.entries(j.cases)) {
    (all[k] ??= []).push(...xs);
    (perRep[k] ??= []).push(med(xs));
  }
}
console.log(`gate probe, ${reps} objects x ${n} each, colo ${colo || "?"} (ms: median, p90, max; then each object's median)`);
for (const [k, xs] of Object.entries(all)) console.log(`${k.padEnd(13)} ${String(med(xs)).padStart(5)} ${String(pct(xs, 0.9)).padStart(5)} ${String(Math.max(...xs)).padStart(5)}   ${perRep[k]!.join(" ")}`);
console.log(`GATEBENCH ${JSON.stringify({ colo, reps, n, cases: Object.fromEntries(Object.entries(all).map(([k, xs]) => [k, { median: med(xs), p90: pct(xs, 0.9), max: Math.max(...xs) }])) })}`);
