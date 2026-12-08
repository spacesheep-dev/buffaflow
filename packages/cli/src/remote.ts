// An engine somewhere else, over Connect (EngineService in proto/graphengine/v1/runs.proto): `run --remote <url>`
// starts and follows a run there, `replay --remote <url> <run>` reads its journal from there.
import { Code, ConnectError, createClient, type Client } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { journalEntryFromProto, runViewFromProto, startToProto, type RunStatus, type RunView, type StartRequest } from "@graph-engine/core";
import { EngineService } from "@graph-engine/proto";
import type { Io } from "./main.ts";
import { JournalPrinter } from "./print.ts";
import { sleep, UsageError } from "./util.ts";

export type Engine = Client<typeof EngineService>;

export function engineAt(url: string): Engine {
  let base: URL;
  try {
    base = new URL(url);
  } catch {
    throw new UsageError(`--remote ${url} isn't a URL`);
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") throw new UsageError(`--remote ${url} must be http:// or https://`);
  return createClient(EngineService, createConnectTransport({ baseUrl: base.href.replace(/\/$/, ""), httpVersion: "1.1" }));
}

/** A Connect error as one line naming the engine; the stack stays out. */
export function remoteError(url: string, e: unknown): Error {
  const err = ConnectError.from(e);
  const why = err.code === Code.Unavailable || err.code === Code.Unknown ? `no answer (${err.rawMessage})` : `${Code[err.code]}: ${err.rawMessage}`;
  return new Error(`${url}: ${why}`);
}

/** A run's journal as format 1 JSON lines, read from the engine page by page. */
export async function exportJournal(url: string, run: string): Promise<string> {
  let text = "";
  try {
    for await (const page of engineAt(url).exportJournal({ run })) text += page.lines;
  } catch (e) {
    throw remoteError(url, e);
  }
  return text;
}

const TERMINAL: RunStatus[] = ["done", "failed", "cancelled"];

/**
 * Start a run on the engine at `url` and print its entries as they're written, until it ends, waits on something
 * outside, or `maxWait` passes. The engine's own host runs the steps, and its own timers wake the run.
 */
export async function runRemote(url: string, start: StartRequest, opts: { maxWait: number; quiet: boolean; json: boolean }, io: Io): Promise<number> {
  const engine = engineAt(url);
  try {
    const started = await engine.startRun(startToProto(start));
    const run = started.run;
    if (started.existing && !opts.quiet) io.out(`start key "${start.startKey}" is ${run}'s already: not started again`);
    const printer = new JournalPrinter(io.out, { color: io.color });
    let last = 0;
    const print = (m: Parameters<typeof journalEntryFromProto>[0]) => {
      if (m.seq <= last) return;
      last = m.seq;
      if (!opts.quiet) printer.print(journalEntryFromProto(m));
    };
    // The live stream prints; GetRun says when to stop. What the stream hadn't sent by then is read after it.
    const stop = new AbortController();
    const watching = (async () => {
      try {
        for await (const r of engine.watchRun({ run, afterSeq: 0 }, { signal: stop.signal })) if (r.entry) print(r.entry);
      } catch (e) {
        if (!stop.signal.aborted) throw e;
      }
    })();
    const until = Date.now() + opts.maxWait;
    let view: RunView;
    for (;;) {
      view = runViewFromProto((await engine.getRun({ run })).run!);
      if (TERMINAL.includes(view.index.status) || view.index.status === "waiting" || Date.now() >= until) break;
      await Promise.race([sleep(250), watching]);
    }
    stop.abort();
    await watching;
    for (;;) {
      const page = await engine.listRunEvents({ run, afterSeq: last });
      if (!page.events.length) break;
      page.events.forEach(print);
    }
    const r = view.index;
    if (opts.json) io.out(JSON.stringify(view));
    else if (!opts.quiet) io.out(`\n${r.run} is ${r.status}${r.summary ? `: ${r.summary}` : ""}${r.status === "running" || r.status === "waiting" ? `\n  it carries on at ${url}` : ""}`);
    return r.status === "failed" ? 1 : 0;
  } catch (e) {
    throw remoteError(url, e);
  }
}
