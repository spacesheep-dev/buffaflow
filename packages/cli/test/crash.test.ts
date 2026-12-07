// The crash test: start a run, kill -9 the process while a step is with the host, resume, and check every step
// finished once. The CLI runs as its own process, as a person would run it.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { Graph, JournalEntry } from "@graph-engine/core";
import { openSqlite } from "@graph-engine/store-sqlite";
import type { CallLogLine } from "../src/host.ts";
import { hasEngine, runIdIn, tmp } from "./helpers.ts";

const BIN = resolve(import.meta.dirname, "../bin/graph-engine.ts");

const graph: Graph = {
  version: "1",
  nodes: [
    { id: "start", type: "demo.start" },
    { id: "a", type: "demo.step" },
    { id: "b", type: "demo.slow", timeout: "30s" },
    { id: "c", type: "demo.step" },
  ],
  wires: [
    { from: { node: "start", port: "then" }, to: { node: "a", port: "run" } },
    { from: { node: "a", port: "then" }, to: { node: "b", port: "run" } },
    { from: { node: "b", port: "then" }, to: { node: "c", port: "run" } },
    { from: { node: "a", port: "n" }, to: { node: "c", port: "n" } },
  ],
};

function cliProcess(args: string[], cwd: string) {
  const child = spawn(process.execPath, [BIN, ...args, "--no-color"], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  return { child, output: () => out, exited };
}

async function until(check: () => boolean, ms: number, what: string) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe.skipIf(!hasEngine)("crash test", () => {
  it("kill -9 mid-step, resume: every step is done once", { timeout: 30_000 }, async () => {
    const dir = tmp("ge-crash-");
    const calls = join(dir, "calls.jsonl");
    writeFileSync(join(dir, "graph.json"), JSON.stringify(graph));
    writeFileSync(
      join(dir, "fixtures.json"),
      JSON.stringify({
        steps: {
          a: { done: { outputs: { n: 7 } } },
          b: { done: { outputs: { slow: true } }, delay: "2s" },
          c: { done: { outputs: { got: "{{input.n}}" } } },
        },
      }),
    );
    const common = ["--db", "runs.sqlite", "--calls", calls];

    // 1. Start, and kill it while b is with the host.
    const first = cliProcess(["run", "graph.json", ...common], dir);
    const bStarted = () =>
      existsSync(calls) && readFileSync(calls, "utf8").split("\n").some((l) => l.includes('"phase":"start"') && l.includes('"step":"b"'));
    await until(bStarted, 15_000, "b to reach the host");
    first.child.kill("SIGKILL");
    expect(await first.exited).toBe(null);
    const run = runIdIn(first.output());
    expect(run, first.output()).toBeDefined();
    expect(first.output()).not.toContain("■ run");

    // 2. Resume in a new process: it ends done.
    const second = cliProcess(["resume", run!, ...common], dir);
    expect(await second.exited, second.output()).toBe(0);
    expect(second.output()).toMatch(/■ run done/);

    // 3. The journal: each step done exactly once, and b started once (the resume re-sent the same attempt).
    const db = openSqlite(join(dir, "runs.sqlite"));
    const journal: JournalEntry[] = await db.store.read(run!);
    await db.close();
    const count = (type: string, step: string) => journal.filter((e) => e.type === type && "step" in e && e.step === step).length;
    for (const step of ["start", "a", "b", "c"]) expect(count("step_done", step), step).toBe(1);
    expect(count("step_started", "b")).toBe(1);
    expect(journal.filter((e) => e.type === "run_ended")).toHaveLength(1);
    const c = journal.find((e) => e.type === "step_done" && e.step === "c");
    expect(c).toMatchObject({ outputs: { got: 7 } });

    // 4. The host: b was called twice with the same key and attempt (the first call died with the process); every
    // other step once. Each key answered once.
    const log = readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l) as CallLogLine);
    const starts = (step: string) => log.filter((l) => l.phase === "start" && l.step === step);
    expect(starts("a")).toHaveLength(1);
    expect(starts("c")).toHaveLength(1);
    expect(starts("b").map((l) => [l.key, l.attempt])).toEqual([
      [`${run}/b`, 1],
      [`${run}/b`, 1],
    ]);
    const ends = log.filter((l) => l.phase === "end").map((l) => l.key);
    expect(new Set(ends).size).toBe(ends.length);
    expect(ends.sort()).toEqual([`${run}/a`, `${run}/b`, `${run}/c`].sort());
  });
});
