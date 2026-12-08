// `graph-engine`: run graphs on a laptop, on a SQLite file, with stand-in nodes.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Graph, Json, RunId, RunStatus, RunView, Signal, StartRequest } from "@graph-engine/core";
import { dbPath, fileExists, NotReadyError, openEnv, type Env, type EnvOptions } from "./env.ts";
import type { Fixtures } from "./host.ts";
import { defaultFixtures, hostSpec } from "./hosts.ts";
import { JournalPrinter, runSummary, runTable } from "./print.ts";
import { clockTime, flag, need, newRunId, newSignalId, parseArgs, parseDuration, sleep, UsageError, type Parsed } from "./util.ts";

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
  color: boolean;
}

const defaultIo = (): Io => ({
  out: (line) => process.stdout.write(line + "\n"),
  err: (line) => process.stderr.write(line + "\n"),
  color: !!process.stdout.isTTY && !process.env.NO_COLOR,
});

export const USAGE = `graph-engine: run graph workflows on this machine

  run <graph.json> [--input x.json] [--host fixtures.json | --host http://…]   run until it ends or waits
  run <graph.json> --remote <url>    run it on an engine there (Connect), and follow it
  resume <run>                       carry on a run (after a crash, or a wait that's due)
  signal <run> <name> [payload]      send an event or an answer, then carry on
  cancel <run> [--reason text]       stop a run
  ls [--status failed,waiting]       runs, failed first
  show <run>                         a run and each step's state
  history <run>                      its journal, one line per entry
  export <run> > run.jsonl           its journal as a file
  replay <run.jsonl>                 rebuild a run from a journal and check it matches
  replay <run> --remote <url>        the same, with the journal read from an engine there
  new <name>                         scaffold a graph, its fixtures and an input
  dev [--port 7420]                  the HTTP API and runs UI, waking runs when they're due

Every command takes --db <file> (default runs.sqlite, or $GRAPH_ENGINE_DB) and --json.
--otel sends spans and metrics to OpenTelemetry, OTLP over HTTP to $OTEL_EXPORTER_OTLP_ENDPOINT
(default http://localhost:4318).
run, resume and signal take --wait <duration> (default 60s): how long to stay for a retry or a timer
before leaving the run to \`resume\` or \`dev\`. Fixtures and the rest: docs/local.md.`;

const BOOLEAN = ["json", "help", "memory", "no-color", "otel", "quiet", "strict"];

export async function main(argv: string[], io: Io = defaultIo()): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    io.out(USAGE);
    return command ? 0 : 2;
  }
  const args = parseArgs(rest, BOOLEAN);
  if (args.flags["no-color"]) io = { ...io, color: false };
  if (args.flags.help) {
    io.out(USAGE);
    return 0;
  }
  try {
    switch (command) {
      case "run":
        return await cmdRun(args, io);
      case "resume":
        return await cmdResume(args, io);
      case "signal":
        return await cmdSignal(args, io);
      case "cancel":
        return await cmdCancel(args, io);
      case "ls":
        return await cmdLs(args, io);
      case "show":
        return await cmdShow(args, io);
      case "history":
        return await cmdHistory(args, io);
      case "export":
        return await cmdExport(args, io);
      case "replay":
        return await (await import("./replay.ts")).cmdReplay(args, io);
      case "new":
        return await (await import("./scaffold.ts")).cmdNew(args, io);
      case "dev":
        return await (await import("./dev.ts")).cmdDev(args, io);
      default:
        throw new UsageError(`no command "${command}"`);
    }
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`graph-engine: ${e.message}\nrun graph-engine --help for the commands`);
      return 2;
    }
    if (e instanceof NotReadyError) {
      io.err(`graph-engine: ${e.message}`);
      return 3;
    }
    io.err(`graph-engine: ${(e as Error).message}`);
    if (process.env.GRAPH_ENGINE_DEBUG) io.err((e as Error).stack ?? "");
    return 1;
  }
}

// ---------- shared ----------

export function envOptions(args: Parsed, host?: string): EnvOptions {
  const opts: EnvOptions = {};
  if (!args.flags.memory) opts.db = dbPath(flag(args, "db"));
  if (host !== undefined) opts.host = host;
  const calls = flag(args, "calls") ?? process.env.GRAPH_ENGINE_CALL_LOG;
  if (calls) opts.callLog = resolve(calls);
  if (args.flags.otel) opts.otel = true;
  return opts;
}

async function withEnv<T>(args: Parsed, fn: (env: Env) => Promise<T>, host?: string): Promise<T> {
  const env = await openEnv(envOptions(args, host));
  try {
    return await fn(env);
  } finally {
    await env.close();
  }
}

export function readJsonFile<T = Json>(path: string, what: string): T {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new UsageError(`can't read ${what} ${path}`);
  }
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    throw new UsageError(`${what} ${path} isn't JSON: ${(e as Error).message}`);
  }
}

/** JSON typed inline, or a file of it, or (for a payload) a plain word. */
function jsonArg(text: string, what: string, wordOk = false): Json {
  const t = text.trim();
  if (/^[{["]|^-?\d|^(true|false|null)$/.test(t)) {
    try {
      return JSON.parse(t) as Json;
    } catch (e) {
      if (!wordOk && !fileExists(text)) throw new UsageError(`${what} isn't JSON: ${(e as Error).message}`);
    }
  }
  if (fileExists(text)) return readJsonFile(text, what);
  if (wordOk) return text;
  throw new UsageError(`${what} ${text}: no such file, and not JSON`);
}

const TERMINAL: RunStatus[] = ["done", "failed", "cancelled"];

async function getRun(env: Env, run: RunId): Promise<RunView> {
  const view = await env.engine.getRun(run);
  if (!view) throw new Error(`no run ${run} here (runs file: ${env.db ?? "memory"})`);
  return view;
}

/** Print each new entry of this run as it's appended. */
function follow(env: Env, run: () => RunId | undefined, io: Io, quiet: boolean): () => void {
  const printer = new JournalPrinter(io.out, { color: io.color });
  return env.onAppend((r, entries) => {
    if (r !== run() || quiet) return;
    for (const e of entries) printer.print(e);
  });
}

/**
 * Carry the run on in this process until it ends, waits on something outside, or its next wake is further than
 * `maxWait` away. Returns the run as it stands.
 */
async function settle(env: Env, run: RunId, maxWait: number, io: Io): Promise<RunView> {
  for (;;) {
    // Wait for the run to settle, but wake it if its timer comes due first (a host call past its deadline).
    const next = env.localTimer.nextAt(run);
    const due = next === undefined ? Infinity : Math.max(0, next - env.clock.now());
    const settled = env.settled(run).then(() => "settled" as const);
    let handle: ReturnType<typeof setTimeout> | undefined;
    const first =
      due <= maxWait ? await Promise.race([settled, new Promise<"timer">((ok) => (handle = setTimeout(() => ok("timer"), due)))]) : await settled;
    clearTimeout(handle);
    if (first === "timer") {
      await env.engine.wake(run);
      continue;
    }
    const view = await getRun(env, run);
    if (TERMINAL.includes(view.index.status)) return view;
    const at = env.localTimer.nextAt(run);
    if (at === undefined || at - env.clock.now() > maxWait) return view;
    const ms = Math.max(0, at - env.clock.now());
    if (ms >= 2000) io.err(`… next wake at ${clockTime(at)}, in ${Math.round(ms / 1000)}s (--wait 0 leaves it for resume or dev)`);
    await sleep(ms);
    await env.engine.wake(run);
  }
}

function report(view: RunView, io: Io, json: boolean): number {
  const r = view.index;
  if (json) {
    io.out(JSON.stringify(view));
  } else if (r.status === "waiting" || r.status === "running") {
    const waits = view.steps.filter((s) => s.status === "waiting");
    io.out(`\n${r.run} is ${r.status}${r.summary ? `: ${r.summary}` : ""}`);
    for (const s of waits) {
      const match = s.waitingOn?.match;
      if (!match) continue;
      const where = match.where ? ` '${JSON.stringify(match.where)}'` : "";
      io.out(`  send it:   graph-engine signal ${r.run} ${match.name}${where}`);
    }
    io.out(`  carry on:  graph-engine resume ${r.run}   (or keep graph-engine dev running)`);
  }
  return r.status === "failed" ? 1 : 0;
}

function waitFlag(args: Parsed): number {
  const w = flag(args, "wait");
  return w === undefined ? 60_000 : w === "0" ? 0 : parseDuration(w);
}

// ---------- commands ----------

async function cmdRun(args: Parsed, io: Io): Promise<number> {
  const graphPath = need(args, 0, "the graph: graph-engine run <graph.json>");
  const graph = readJsonFile<Graph>(graphPath, "graph");
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.wires)) throw new UsageError(`${graphPath} isn't a graph: it needs nodes and wires`);
  const remote = flag(args, "remote");
  if (remote !== undefined) {
    // The engine there runs the steps with its own host: no fixtures, no runs file here.
    if (flag(args, "host") !== undefined) throw new UsageError("--host is for a run on this machine: with --remote, the engine there runs the steps");
    const inputFlag = flag(args, "input");
    const start: StartRequest = { scope: flag(args, "scope") ?? "local", graph, input: inputFlag === undefined ? {} : jsonArg(inputFlag, "input") };
    const workflow = flag(args, "workflow");
    if (workflow) start.workflow = workflow;
    const startKey = flag(args, "start-key");
    if (startKey) start.startKey = startKey;
    const { runRemote } = await import("./remote.ts");
    return runRemote(remote, start, { maxWait: waitFlag(args), json: !!args.flags.json, quiet: !!args.flags.json || !!args.flags.quiet }, io);
  }
  const spec = hostSpec(flag(args, "host") ?? defaultFixtures(graphPath, fileExists));
  // A fixtures file may carry the run's scope, workflow, input and start key (a test graph's host.json does).
  const fixtures: Fixtures = spec && !/^https?:/.test(spec) ? readJsonFile<Fixtures>(spec, "fixtures") : {};
  const inputFlag = flag(args, "input");
  // No input is {}, as the test runner has it: the event's outputs are then empty rather than {value: null}.
  const input = inputFlag === undefined ? (fixtures.input ?? {}) : jsonArg(inputFlag, "input");
  const json = !!args.flags.json;
  const quiet = json || !!args.flags.quiet;

  const envOpts = envOptions(args, spec);
  if (fixtures.limits) envOpts.limits = fixtures.limits;
  const env = await openEnv(envOpts);
  try {
    const id = newRunId(env.clock.now());
    let run: RunId = id;
    const stop = follow(env, () => run, io, quiet);
    env.ids.push(id);
    env.hosts.prepare(id, graph, spec);
    if (!spec && !quiet) io.err("no fixtures: every step a host would run answers done with {} (--host fixtures.json)");
    const req: Parameters<typeof env.engine.start>[0] = { scope: flag(args, "scope") ?? fixtures.scope ?? "local", graph };
    if (input !== undefined) req.input = input;
    const workflow = flag(args, "workflow") ?? fixtures.workflow;
    if (workflow) req.workflow = workflow;
    const startKey = flag(args, "start-key") ?? fixtures.startKey ?? undefined;
    if (startKey) req.startKey = startKey;
    if (fixtures.actor !== undefined) req.actor = fixtures.actor;
    const started = await env.engine.start(req);
    run = started.run;
    if (started.existing && !quiet) io.out(`start key "${startKey}" is ${run}'s already: not started again`);
    try {
      return report(await settle(env, run, waitFlag(args), io), io, json);
    } finally {
      stop();
    }
  } finally {
    await env.close();
  }
}

/** Wake or signal a run, then follow it until it settles. */
async function carryOn(env: Env, args: Parsed, io: Io, run: RunId, act: () => Promise<void>): Promise<number> {
  const given = flag(args, "host");
  if (given !== undefined) await env.learn(run, hostSpec(given));
  await getRun(env, run);
  const json = !!args.flags.json;
  const stop = follow(env, () => run, io, json || !!args.flags.quiet);
  try {
    await act();
    return report(await settle(env, run, waitFlag(args), io), io, json);
  } finally {
    stop();
  }
}

async function cmdResume(args: Parsed, io: Io): Promise<number> {
  const run = need(args, 0, "the run: graph-engine resume <run>");
  return withEnv(args, async (env) => {
    const view = await getRun(env, run);
    if (TERMINAL.includes(view.index.status)) {
      io.out(`${run} is ${view.index.status} already: nothing to resume`);
      return view.index.status === "failed" ? 1 : 0;
    }
    if (!args.flags.json) io.out(`${clockTime(Date.now())}  resuming ${run}: ${view.index.status}, ${view.index.steps} steps done`);
    return carryOn(env, args, io, run, () => env.engine.wake(run));
  });
}

async function cmdSignal(args: Parsed, io: Io): Promise<number> {
  const run = need(args, 0, "the run: graph-engine signal <run> <name> [payload]");
  const name = need(args, 1, "the signal's name: graph-engine signal <run> <name> [payload]");
  const raw = args.positional[2];
  const signal: Signal = { id: flag(args, "id") ?? newSignalId(), name };
  if (raw !== undefined) signal.payload = jsonArg(raw, "payload", true);
  return withEnv(args, (env) => carryOn(env, args, io, run, () => env.engine.signal(run, signal)));
}

async function cmdCancel(args: Parsed, io: Io): Promise<number> {
  const run = need(args, 0, "the run: graph-engine cancel <run>");
  return withEnv(args, async (env) => {
    const view0 = await getRun(env, run);
    const json = !!args.flags.json;
    const stop = follow(env, () => run, io, json);
    try {
      await env.engine.cancel(run, flag(args, "reason") ?? "cancelled from the command line");
      await env.settled(run);
    } finally {
      stop();
    }
    const view = await getRun(env, run);
    if (json) io.out(JSON.stringify(view));
    else if (TERMINAL.includes(view0.index.status)) io.out(`${run} was ${view0.index.status} already: nothing to cancel`);
    return 0;
  });
}

async function cmdLs(args: Parsed, io: Io): Promise<number> {
  return withEnv(args, async (env) => {
    const q: Parameters<typeof env.engine.listRuns>[0] = { failedFirst: true, limit: Number(flag(args, "limit") ?? 50) };
    const status = flag(args, "status");
    if (status) q.status = status.split(",") as RunStatus[];
    const workflow = flag(args, "workflow");
    if (workflow) q.workflow = workflow;
    const { runs } = await env.engine.listRuns(q);
    io.out(args.flags.json ? JSON.stringify(runs) : runTable(runs));
    return 0;
  });
}

async function cmdShow(args: Parsed, io: Io): Promise<number> {
  const run = need(args, 0, "the run: graph-engine show <run>");
  return withEnv(args, async (env) => {
    const view = await getRun(env, run);
    io.out(args.flags.json ? JSON.stringify(view, null, 2) : runSummary(view));
    return 0;
  });
}

async function cmdHistory(args: Parsed, io: Io): Promise<number> {
  const run = need(args, 0, "the run: graph-engine history <run>");
  return withEnv(args, async (env) => {
    await getRun(env, run);
    const printer = new JournalPrinter(io.out, { color: io.color });
    let after = 0;
    for (;;) {
      const page = await env.engine.listRunEvents(run, after, 500);
      if (page.length === 0) break;
      for (const e of page) {
        if (args.flags.json) io.out(JSON.stringify(e));
        else printer.print(e);
      }
      after = page[page.length - 1]!.seq;
    }
    return 0;
  });
}

async function cmdExport(args: Parsed, io: Io): Promise<number> {
  const run = need(args, 0, "the run: graph-engine export <run> > run.jsonl");
  return withEnv(args, async (env) => {
    await getRun(env, run);
    for await (const page of env.engine.exportJournalPages(run)) io.out(page.replace(/\n$/, ""));
    return 0;
  });
}
