// Big runs in the real Worker: a For each over 10,000 items (the engine's cap) with 4 and 10 steps an item, and two
// of the latter nested, parked on a wait at the end. For each: the time to build it, to resume it after the object
// is aborted, and what getRun, listRunEvents and exportJournal cost or whether they still answer.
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

function big(items: number, stepsPerItem: number, outer: number): Graph {
  const body = Array.from({ length: stepsPerItem }, (_, i) => `b${i}`);
  const nodes: unknown[] = [
    { id: "ev", type: "bench.start" },
    { id: "each", type: "flow.for_each", values: { items: Array.from({ length: items }, (_, i) => i), concurrency: 20 } },
    ...body.map((id) => ({ id, type: "bench.step" })),
    { id: "park", type: "bench.park" },
  ];
  const wires = [wire("each", "each", body[0]!), ...body.slice(1).map((id, i) => wire(body[i]!, "then", id))];
  if (outer > 1) {
    nodes.push({ id: "outer", type: "flow.for_each", values: { items: Array.from({ length: outer }, (_, i) => i), concurrency: 1 } });
    wires.push(wire("ev", "then", "outer"), wire("outer", "each", "each"), wire("outer", "done", "park"));
  } else wires.push(wire("ev", "then", "each"), wire("each", "done", "park"));
  return { version: "v1", nodes, wires } as Graph;
}

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value?: T; error?: string }> {
  const t0 = Date.now();
  try {
    const value = await fn();
    return { ms: Date.now() - t0, value };
  } catch (err) {
    return { ms: Date.now() - t0, error: String((err as Error).message ?? err).slice(0, 160) };
  }
}

async function measure(name: string, graph: Graph): Promise<void> {
  const t0 = Date.now();
  const { run } = await engine.start({ scope: `big_${name.replace(/\W/g, "_")}`, workflow: "big", graph, input: {} });
  let st = await runObject(run).status();
  while (st.runStatus !== "waiting") {
    if (st.runStatus === "failed" || Date.now() - t0 > 1_500_000) throw new Error(`${name}: ${st.runStatus ?? "no row"} after ${Date.now() - t0} ms at seq ${st.lastSeq}`);
    await sleep(250);
    st = await runObject(run).status();
  }
  const buildMs = Date.now() - t0;
  const out: Record<string, unknown> = { name, entries: st.lastSeq, hostSteps: st.spent.hostCalls, buildMs, sqliteMB: +(st.bytes / 1048576).toFixed(1) };

  await runObject(run).testAbort().catch(() => {}); // memory gone, storage kept
  const resume = await timed(() => runObject(run).wake(run)); // the first call replays the journal
  out.resumeMs = resume.error ?? resume.ms;
  const again = await timed(() => runObject(run).wake(run));
  out.wakeWarmMs = again.error ?? again.ms;

  const view = await timed(() => engine.getRun(run));
  out.getRun = view.error ?? { ms: view.ms, steps: (view.value as { steps: unknown[] }).steps.length, jsonMB: +(JSON.stringify(view.value).length / 1048576).toFixed(1) };
  const page = await timed(() => engine.listRunEvents(run, 0, 1000));
  out.listEvents1000 = page.error ?? { ms: page.ms };
  const all = await timed(() => engine.listRunEvents(run));
  out.listEventsAll = all.error ?? { ms: all.ms, entries: (all.value as unknown[]).length };
  const exp = await timed(() => engine.exportJournal(run));
  out.exportJournal = exp.error ?? { ms: exp.ms, MB: +((exp.value as string).length / 1048576).toFixed(1) };
  console.log("BIG " + JSON.stringify(out));
  await engine.cancel(run, "bench over").catch(() => {});
}

it("10,000 items x 4 steps (100k entries)", () => measure("10,000 x 4", big(10_000, 4, 1)));
it("10,000 items x 10 steps (220k entries)", () => measure("10,000 x 10", big(10_000, 10, 1)));
it("2 x 10,000 items x 10 steps (440k entries)", () => measure("2 x 10,000 x 10", big(10_000, 10, 2)));
