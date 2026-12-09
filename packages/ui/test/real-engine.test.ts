// The UI against the real engine: the Rust `buffaflow dev` on a SQLite file, its steps answered by the stand-in host
// (crates/host.ts) from the UI's seed fixtures (scripts/real), and the UI's own Client calling it over Connect, as the
// app does in a browser. No browser: this is the app's data path, end to end. The binary is
// crates/target/debug/buffaflow ($BUFFAFLOW_BIN), built first if it isn't there.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Graph, JournalEntry } from "@buffaflow/core";
import { Client } from "../src/api.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const seeds = join(root, "packages/ui/scripts/real");
const bin = process.env.BUFFAFLOW_BIN ?? join(root, "crates/target/debug/buffaflow");

/** A port nothing is listening on, from the OS. */
const freePort = () =>
  new Promise<number>((done) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => done(port));
    });
  });

const until = async <T>(what: string, fn: () => Promise<T | undefined>, ms = 10_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

let dir: string;
const procs: ChildProcess[] = [];
let client: Client;

beforeAll(async () => {
  // cargo from ~/.cargo/bin too, as the root `wasm` script finds it.
  const PATH = `${process.env.HOME}/.cargo/bin:${process.env.PATH}`;
  if (!existsSync(bin)) execFileSync("cargo", ["build", "-q", "-p", "buffaflow"], { cwd: join(root, "crates"), stdio: "inherit", env: { ...process.env, PATH } });
  dir = mkdtempSync(join(tmpdir(), "bf-ui-real-"));
  for (const g of ["approval", "invoice"]) for (const f of [`${g}.json`, `${g}.fixtures.json`]) cpSync(join(seeds, f), join(dir, "workflows", f));
  const [hostPort, port] = [await freePort(), await freePort()];
  const run = (cmd: string, args: string[], env: Record<string, string> = {}) => {
    const p = spawn(cmd, args, { cwd: dir, env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "inherit"] });
    procs.push(p);
  };
  run(process.execPath, [join(root, "crates/host.ts"), "--port", String(hostPort), "--workflows", "workflows"]);
  run(bin, ["dev", "--port", String(port), "--workflows", "workflows", "--db", "runs.sqlite"], { BUFFAFLOW_HOST: `http://127.0.0.1:${hostPort}` });
  await until("the host", async () => ((await fetch(`http://127.0.0.1:${hostPort}/calls`)).ok ? true : undefined));
  client = new Client(`http://127.0.0.1:${port}`);
  await until("buffaflow dev", async () => ((await client.hasLibrary()) ? true : undefined));
}, 300_000);

afterAll(() => {
  for (const p of procs) p.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** The run's journal from the watch, up to the entry `stop` picks. */
const watchUntil = (run: string, stop: (e: JournalEntry) => boolean) =>
  new Promise<JournalEntry[]>((done, fail) => {
    const seen: JournalEntry[] = [];
    const timer = setTimeout(() => (end(), fail(new Error(`watch: no stop entry in ${seen.map((e) => e.type).join(", ")}`))), 10_000);
    const end = client.watch(run, 0, (e) => {
      seen.push(e);
      if (stop(e)) (clearTimeout(timer), end(), done(seen));
    }, () => {});
  });

describe("the UI's Client against buffaflow dev", () => {
  test("the library: workflows, node types, and the editor's check", async () => {
    expect((await client.listWorkflows()).map((w) => w.id).sort()).toEqual(["approval", "invoice"]);
    const wf = await client.getWorkflow("approval");
    expect(wf.graph.nodes.map((n) => n.id)).toEqual(["tagged", "build", "ask", "answer", "ship", "tell"]);
    expect((await client.nodeTypes()).map((t) => t.name)).toEqual(expect.arrayContaining(["ci.build", "http", "record.set"]));
    // The editor's problems come from here (graph/check.ts): none on a seed graph, and a wire to nowhere is one.
    expect(await client.checkGraph(wf.graph)).toEqual([]);
    const broken: Graph = { ...wf.graph, wires: [...wf.graph.wires, { from: { node: "ship", port: "then" }, to: { node: "nowhere", port: "run" } }] };
    const problems = await client.checkGraph(broken);
    expect(problems.some((p) => p.severity === "error" && JSON.stringify(p).includes("nowhere"))).toBe(true);
  });

  test("start a run, see it wait on a person, answer it, see it end", async () => {
    const { graph } = await client.getWorkflow("approval");
    const { run, existing } = await client.startRun({ workflow: "approval", graph, input: { tag: "v2.4.0" } });
    expect(existing).toBe(false);
    await watchUntil(run, (e) => e.type === "step_waiting");
    const waiting = await client.waitingRuns();
    expect(waiting.rows.map((r) => r.run)).toContain(run);
    expect((await client.getView(run)).index.status).toBe("waiting");

    await client.signal(run, { id: "approve-1", name: "answer", payload: { ask: `deploy-${run}`, choice: "approve" } });
    const entries = await watchUntil(run, (e) => e.type === "run_ended");
    expect(entries.at(-1)).toMatchObject({ type: "run_ended", status: "done" });

    const { view, events } = await client.getRun(run);
    expect(view.index.status).toBe("done");
    expect(events.map((e) => e.seq)).toEqual(entries.map((e) => e.seq));
    expect(Object.fromEntries(view.steps.map((s) => [s.node, s.status]))).toEqual({ tagged: "done", build: "done", ask: "done", answer: "done", ship: "done", tell: "not_run" });
    expect((await client.listRunsOf("approval")).map((r) => r.run)).toEqual([run]);
  });

  // PROJ-110: the stream of a run that ended closes; the watch stays live, not "down" then "live" again a second later.
  test("a watch of an ended run settles live, with no reconnect flicker", async () => {
    const { graph } = await client.getWorkflow("invoice");
    const { run } = await client.startRun({ workflow: "invoice", graph });
    await watchUntil(run, (e) => e.type === "run_ended");
    const states: boolean[] = [];
    const end = client.watch(run, 0, () => {}, (live) => states.push(live));
    await new Promise((r) => setTimeout(r, 2_500));
    end();
    expect(states).not.toContain(false);
    expect(states[0]).toBe(true);
  });

  test("a failed step, reset from the run page, gets through", async () => {
    const { graph } = await client.getWorkflow("invoice");
    const { run } = await client.startRun({ workflow: "invoice", graph });
    await watchUntil(run, (e) => e.type === "run_ended");
    expect((await client.listRuns()).find((r) => r.run === run)?.status).toBe("failed");

    await client.reset(run, "fetch");
    await until("the run done", async () => ((await client.getView(run)).index.status === "done" ? true : undefined));
    const { view } = await client.getRun(run);
    const fetched = view.steps.find((s) => s.node === "fetch")!;
    expect(fetched).toMatchObject({ status: "done", attempts: 2 });
    // The step panel reads a step's outputs as the payload of its last entry.
    expect(await client.getPayload(run, fetched.lastSeq!)).toEqual({ rows: 31 });
  });
});
