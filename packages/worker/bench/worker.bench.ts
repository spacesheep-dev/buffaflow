// A 1,000-step chain and a For each over 1,000 items in the real Worker, against a host that answers at once.
// Each result is printed as a `BENCH {json}` line; bench/worker.ts at the repo root collects them.
import { env } from "cloudflare:workers";
import { it } from "vitest";
import type { Graph, RunId } from "@graph-engine/core";
import type { Remote } from "../src/env.ts";
import type { Engine } from "../src/index.ts";
import type { RunObject } from "../src/run-object.ts";

const bindings = env as unknown as { ENGINE: unknown; RUN: DurableObjectNamespace };
const engine = bindings.ENGINE as Remote<Omit<Engine, "fetch" | "ctx" | "env">>;
const runObject = (run: RunId) => bindings.RUN.getByName(run) as unknown as Remote<RunObject>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const wire = (from: string, port: string, to: string) => ({ from: { node: from, port }, to: { node: to, port: "run" } });

function linear(n: number): Graph {
  const nodes = [{ id: "ev", type: "bench.start" }, ...Array.from({ length: n }, (_, i) => ({ id: `s${i}`, type: "bench.step" }))];
  const wires = Array.from({ length: n }, (_, i) => wire(i ? `s${i - 1}` : "ev", "then", `s${i}`));
  return { version: "v1", nodes, wires } as Graph;
}
function forEach(n: number, concurrency: number): Graph {
  return {
    version: "v1",
    nodes: [
      { id: "ev", type: "bench.start" },
      { id: "each", type: "flow.for_each", values: { items: Array.from({ length: n }, (_, i) => i), concurrency } },
      { id: "s", type: "bench.step" },
    ],
    wires: [wire("ev", "then", "each"), wire("each", "each", "s")],
  } as Graph;
}

const REPS = 5;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;

async function measure(name: string, graph: Graph, hostSteps: number): Promise<void> {
  const samples: { ms: number; host: number; limiter: number; index: number; entries: number; hostCalls: number; limiterCalls: number; indexCalls: number }[] = [];
  for (let rep = 0; rep < REPS + 1; rep++) {
    const t0 = Date.now();
    const { run } = await engine.start({ scope: `bench_${name.replace(/\W/g, "_")}_${rep}`, workflow: "bench", graph, input: {} });
    let st = await runObject(run).status();
    while (st.runStatus !== "done") {
      if (st.runStatus === "failed" || Date.now() - t0 > 300_000) throw new Error(`${name}: ${st.runStatus ?? "no row"} after ${Date.now() - t0} ms`);
      await sleep(10);
      st = await runObject(run).status();
    }
    const ms = Date.now() - t0;
    if (st.spent.hostCalls !== hostSteps) throw new Error(`${name}: ${st.spent.hostCalls} host calls, expected ${hostSteps}`);
    if (rep > 0) samples.push({ ms, ...st.spent, entries: st.lastSeq }); // the first run warms the isolate up
  }
  const m = (k: keyof (typeof samples)[number]) => median(samples.map((s) => s[k]));
  const ms = m("ms");
  console.log(
    "BENCH " +
      JSON.stringify({
        name, hostSteps, reps: REPS, ms, stepsPerSec: Math.round((hostSteps / ms) * 1000), usPerStep: Math.round((ms / hostSteps) * 1000),
        hostUs: Math.round((m("host") / hostSteps) * 1000), limiterUs: Math.round((m("limiter") / hostSteps) * 1000),
        indexUs: Math.round((m("index") / hostSteps) * 1000),
        hostCalls: m("hostCalls"), limiterCalls: m("limiterCalls"), indexCalls: m("indexCalls"), entries: m("entries"),
      }),
  );
}

it("linear 1,000", () => measure("linear 1,000", linear(1000), 1000));
it("for_each 1,000", () => measure("for_each 1,000", forEach(1000, 1), 1000));
it("for_each 1,000, concurrency 20", () => measure("for_each 1,000, concurrency 20", forEach(1000, 20), 1000));
