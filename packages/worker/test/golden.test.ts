// Every graph in testdata/graphs, run in the Worker (its Durable Object, its SQLite, its alarm, its lock, a real
// abort for each restart) on a test clock, and compared with its golden journal: the same entries, at the same
// times (docs/semantics.md, 9). Then the run is read again over Connect, in binary and in proto JSON: every entry and
// the run's view come back as the engine gave them, so the proto converters carry every golden entry.
//
// The host is core's canned host inside the run's isolate. Over the HOST binding, answers to steps
// that run at once arrive one by one, so the journal takes them in arrival order (semantics 1.4): right, but not the
// golden's order. engine.test.ts covers the binding.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createClient } from "@connectrpc/connect";
import { fetchTransport } from "@buffaflow/connect";
import { T0, journalEntryFromProto, parseDuration, runViewFromProto, type Graph, type HostFile, type RunId } from "@buffaflow/core";
import { EngineService } from "@buffaflow/proto";
import type { Remote } from "../src/env.ts";
import type { LimiterObject } from "../src/limiter-object.ts";
import { engine, runObject, sleep } from "./helpers.ts";

const graphs = import.meta.glob<Graph>("../../../testdata/graphs/*.json", { eager: true, import: "default" });
const goldens = import.meta.glob<string>("../../../testdata/golden/*.jsonl", { eager: true, query: "?raw", import: "default" });

const names = Object.keys(graphs)
  .filter((p) => !p.endsWith(".host.json"))
  .map((p) => p.slice(p.lastIndexOf("/") + 1, -".json".length))
  .sort();

const clients = [false, true].map((json) => createClient(EngineService, fetchTransport(engine, { json })));

const limiter = (scope: string) => env.LIMITER.getByName(scope) as unknown as Remote<LimiterObject>;

/** Wait until nothing is in flight, not counting calls the host will never answer (their attempt has to time out). */
async function settle(run: RunId): Promise<void> {
  const ro = runObject(run);
  for (let i = 0; i < 10_000; i++) {
    const now = await ro.testNow();
    const hung = (await ro.testHost(run)).hung.filter((d) => d > now).length;
    if ((await ro.testBusy()) - hung <= 0) return;
    await sleep(1);
  }
  throw new Error(`${run} never settled`);
}

/** Fire every timer due up to `until`, each at its own time. */
async function fire(run: RunId, until: number): Promise<void> {
  const ro = runObject(run);
  for (let guard = 0; guard < 10_000; guard++) {
    const at = await ro.testNextTimer();
    if (at === null || at > until) return;
    await ro.testSetNow(Math.max(at, await ro.testNow()));
    await ro.testAlarm();
    await settle(run);
  }
  throw new Error(`${run}: timers never stopped`);
}

const parse = (jsonl: string) => jsonl.trimEnd().split("\n").map((l) => JSON.parse(l) as unknown);

describe("golden journals, in the Worker", () => {
  it("has the core's test graphs", () => expect(names.length).toBeGreaterThanOrEqual(15));

  names.forEach((name, i) => {
    it(name, async () => {
      const graph = graphs[`../../../testdata/graphs/${name}.json`]!;
      const file = graphs[`../../../testdata/graphs/${name}.host.json`] as unknown as HostFile;
      const golden = goldens[`../../../testdata/golden/${name}.jsonl`]!;
      const goldenRun = (JSON.parse(golden.split("\n")[0]!) as { run: string }).run;

      const run = `run_${"0".repeat(22)}${String(i + 1).padStart(4, "0")}`;
      const scope = file.scope ?? "space_test";
      await limiter(scope).testSetLimits(JSON.stringify(file.limits ?? {}));
      let ro = runObject(run);
      await ro.testUseClock(T0);
      await ro.testUseHost(run, JSON.stringify(file));

      const act = async (fn: () => Promise<unknown>) => {
        await fn();
        await settle(run);
      };
      await act(() =>
        ro.start(run, {
          scope,
          workflow: file.workflow ?? name,
          graph,
          input: file.input ?? {},
          ...(file.startKey != null ? { startKey: file.startKey } : {}),
          ...(file.actor !== undefined ? { actor: file.actor } : {}),
        }),
      );

      let restarts = 0;
      for (const item of file.script ?? []) {
        if ("signal" in item) await act(() => engine.signal(run, item.signal));
        else if ("advance" in item) {
          const target = (await ro.testNow()) + parseDuration(item.advance)!;
          await fire(run, target);
          await ro.testSetNow(target);
        } else if ("cancel" in item) await act(() => engine.cancel(run, item.cancel));
        else if ("retryStep" in item) await act(() => engine.retryStep(run, item.retryStep));
        else if ("resetToNode" in item) await act(() => engine.resetToNode(run, item.resetToNode));
        else if ("restart" in item) {
          // A real restart: the object is aborted, its memory gone; the next call builds it again from SQLite.
          await ro.testAbort().catch(() => {});
          ro = runObject(run); // the old stub is broken with its object
          restarts++;
          await act(() => engine.wake(run));
        } else if ("wake" in item) await act(() => engine.wake(run));
      }
      await fire(run, Number.MAX_SAFE_INTEGER);
      await settle(run);

      const exported = (await engine.exportJournal(run)).split(run).join(goldenRun).trimEnd().split("\n");
      // The Worker keeps the run's W3C trace (random ids) in run_started; the goldens are written with telemetry off.
      const started = JSON.parse(exported[1]!) as { trace?: { traceparent: string } };
      expect(started.trace?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
      delete started.trace;
      exported[1] = JSON.stringify(started);
      const journal = exported.join("\n") + "\n";
      const got = journal.trimEnd().split("\n");
      const want = golden.trimEnd().split("\n");
      const first = got.findIndex((l, j) => JSON.stringify(JSON.parse(l)) !== JSON.stringify(JSON.parse(want[j] ?? "null")));
      if (first >= 0) console.log(`${name} differs at line ${first}:\n  got  ${got.slice(first, first + 3).join("\n       ")}\n  want ${want.slice(first, first + 3).join("\n       ")}`);
      expect(parse(journal)).toEqual(parse(golden));

      const entries = await engine.listRunEvents(run, 0, 5000);
      const view = await engine.getRun(run);
      for (const client of clients) {
        expect((await client.listRunEvents({ run, afterSeq: 0, limit: 5000 })).events.map(journalEntryFromProto)).toEqual(entries);
        expect(runViewFromProto((await client.getRun({ run })).run!)).toEqual(view);
      }

      // No attempt was sent to the host twice, unless it was resumed or the object restarted.
      if (restarts === 0) {
        const seen = new Set<string>();
        for (const c of (await ro.testHost(run)).calls) {
          const k = `${c.key}#${c.attempt}#${c.resume}`;
          if (!c.resume) expect(seen.has(k), `called twice: ${k}`).toBe(false);
          seen.add(k);
        }
      }
    });
  });
});
