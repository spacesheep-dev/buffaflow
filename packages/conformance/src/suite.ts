import { afterEach, describe, expect, it } from "vitest";
import { ConflictError, type JournalEntry, type ListRunsQuery, type RunId, type RunIndexRow, type RunStatus } from "@buffaflow/core";
import { indexRow, runId, sampleEntries, sha256Hex, sleep, TestClock, waitFor } from "./helpers.ts";
import type { Backend, ConformanceTarget, LimitConfig, OpenContext } from "./types.ts";

const LIMITS: LimitConfig = {
  "test.conc": { concurrent: 2 },
  "test.rate": { perMinute: 3 },
  "test.both": { concurrent: 1, perMinute: 2 },
};

/**
 * The suite every store must pass. Call it at the top level of a vitest file:
 *
 *   runConformance({ name: "sqlite", open: async (ctx) => openSqlite(tmpFile(), ctx) });
 */
export function runConformance(target: ConformanceTarget): void {
  const skip = new Set(target.skip ?? []);
  const oneScope = target.listNeedsScope === true;
  /** A list query, with the scope a per-scope index needs. */
  const lq = (q: ListRunsQuery): ListRunsQuery => (oneScope && q.scope === undefined ? { ...q, scope: "space_1" } : q);
  const open: Array<{ close(): Promise<void> }> = [];

  async function setup(limits: LimitConfig = LIMITS) {
    const clock = new TestClock();
    const wakes: Array<{ run: RunId; at: number }> = [];
    const ctx: OpenContext = { clock, limits, leaseMs: 400, onWake: (run) => void wakes.push({ run, at: clock.now() }) };
    const b = await target.open(ctx);
    open.push(b);
    return { b: b as Backend, ctx, clock, wakes };
  }

  describe(`conformance: ${target.name}`, () => {
    afterEach(async () => {
      for (const b of open.splice(0)) await b.close();
    });

    describe.skipIf(skip.has("store"))("journal", () => {
      it("numbers entries from expectSeq + 1 and returns the last seq", async () => {
        const { b } = await setup();
        const run = runId();
        expect(await b.store.lastSeq(run)).toBe(0);
        const es = sampleEntries(run, 5);
        expect(await b.store.append(run, es.slice(0, 1), 0)).toBe(1);
        expect(await b.store.append(run, es.slice(1), 1)).toBe(5);
        expect(await b.store.lastSeq(run)).toBe(5);
        const got = await b.store.read(run);
        expect(got.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
        expect(got).toEqual(es.map((e, i) => ({ ...e, seq: i + 1 })));
      });

      it("throws ConflictError when the journal isn't at expectSeq, and writes nothing", async () => {
        const { b } = await setup();
        const run = runId();
        const es = sampleEntries(run, 6);
        await b.store.append(run, es.slice(0, 3), 0);
        for (const expectSeq of [0, 2, 4]) {
          const err = await b.store.append(run, es.slice(3), expectSeq).catch((e: unknown) => e);
          expect(err).toBeInstanceOf(ConflictError);
          expect(err).toMatchObject({ run, expected: expectSeq, actual: 3 });
        }
        expect(await b.store.lastSeq(run)).toBe(3);
        const fresh = runId();
        const err = await b.store.append(fresh, es.slice(0, 1), 1).catch((e: unknown) => e);
        expect(err).toMatchObject({ run: fresh, expected: 1, actual: 0 });
        expect(err).toBeInstanceOf(ConflictError);
        expect(await b.store.read(fresh)).toEqual([]);
      });

      it("appends atomically: of racing writers at one seq, exactly one wins, and its batch is whole", async () => {
        const { b } = await setup();
        const run = runId();
        await b.store.append(run, sampleEntries(run, 1), 0);
        const writers = Array.from({ length: 12 }, (_, w) =>
          sampleEntries(run, 4).slice(1).map((e) => ({ ...e, at: w })),
        );
        const results = await Promise.allSettled(writers.map((es) => b.store.append(run, es, 1)));
        const won = results.flatMap((r, w) => (r.status === "fulfilled" ? [w] : []));
        expect(won).toHaveLength(1);
        for (const r of results) {
          if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ConflictError);
          else expect(r.value).toBe(4);
        }
        const got = await b.store.read(run, 1);
        expect(got.map((e) => [e.seq, e.at])).toEqual([2, 3, 4].map((s) => [s, won[0]]));
      });

      it("keeps journals apart, and seq per run", async () => {
        const { b } = await setup();
        const [r1, r2] = [runId(), runId()];
        await b.store.append(r1, sampleEntries(r1, 3), 0);
        await b.store.append(r2, sampleEntries(r2, 2), 0);
        expect(await b.store.lastSeq(r1)).toBe(3);
        expect(await b.store.lastSeq(r2)).toBe(2);
        expect((await b.store.read(r2)).every((e) => e.type !== "run_started" || e.run === r2)).toBe(true);
      });

      it("stores a copy: changing what was appended or read doesn't change the journal", async () => {
        const { b } = await setup();
        const run = runId();
        const es = sampleEntries(run, 3);
        await b.store.append(run, es, 0);
        (es[1] as { step: string }).step = "changed";
        const first = await b.store.read(run);
        (first[2] as { port: string }).port = "changed";
        const again = await b.store.read(run);
        expect((again[1] as { step: string }).step).toBe("s0");
        expect((again[2] as { port: string }).port).toBe("then");
      });

      it("keeps every entry type and JSON value as written", async () => {
        const { b } = await setup();
        const run = runId();
        const odd = { s: "é ✓ \u0000 \n \"q\" 𝄞", n: -0.5, big: 2 ** 53 - 1, nul: null, arr: [[], {}, [null]], t: true };
        const entries = [
          ...sampleEntries(run, 1),
          { type: "step_waiting", at: 2, step: "w", wait: { on: "answer", match: { name: "answer", where: { k: 1 } }, timeout: "1d" }, deadline: null },
          { type: "signal_received", at: 3, signal: { id: "sig1", name: "answer", payload: odd } },
          { type: "signal_taken", at: 4, signalId: "sig1", step: "w" },
          { type: "step_failed", at: 5, step: "w", attempt: 1, message: "boom", then: { retryAt: 99 } },
          { type: "step_timed_out", at: 6, step: "w", port: null, next: [] },
          { type: "job_cancel_requested", at: 7, step: "w", job: "job_1" },
          { type: "step_reset", at: 8, step: "w", by: "reset", actor: { id: "u1" } },
          { type: "state_set", at: 9, field: "count", value: { blob: "sha256:00", bytes: 10 } },
          { type: "run_ended", at: 10, status: "failed", reason: "boom", outputs: { x: odd } },
        ] as const;
        await b.store.append(run, entries as never, 0);
        expect(await b.store.read(run)).toEqual(entries.map((e, i) => ({ ...e, seq: i + 1 })));
      });
    });

    describe.skipIf(skip.has("store"))("read paging", () => {
      it("pages with afterSeq and limit, in order", async () => {
        const { b } = await setup();
        const run = runId();
        await b.store.append(run, sampleEntries(run, 25), 0);
        const seqs = (es: JournalEntry[]) => es.map((e) => e.seq);
        expect(seqs(await b.store.read(run, 0, 10))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        expect(seqs(await b.store.read(run, 10, 10))).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
        expect(seqs(await b.store.read(run, 20, 10))).toEqual([21, 22, 23, 24, 25]);
        expect(await b.store.read(run, 25, 10)).toEqual([]);
        expect(await b.store.read(run, 99)).toEqual([]);
        expect(seqs(await b.store.read(run, 23))).toEqual([24, 25]);
        expect(seqs(await b.store.read(run))).toHaveLength(25);
        expect(await b.store.read(runId())).toEqual([]);
      });

      it("reads a 2,000-entry journal back whole, appended in many batches", async () => {
        const { b } = await setup();
        const run = runId();
        const es = sampleEntries(run, 2000);
        let seq = 0;
        for (let i = 0; i < es.length; i += 50) seq = await b.store.append(run, es.slice(i, i + 50), seq);
        expect(seq).toBe(2000);
        const got: JournalEntry[] = [];
        for (let after = 0; ; ) {
          const page = await b.store.read(run, after, 300);
          if (page.length === 0) break;
          got.push(...page);
          after = page[page.length - 1]!.seq;
        }
        expect(got).toEqual(es.map((e, i) => ({ ...e, seq: i + 1 })));
      });
    });

    describe.skipIf(skip.has("store"))("run index", () => {
      it("keeps a waiting row's deadline, moves it and drops it", async () => {
        const { b } = await setup();
        const run = runId();
        const row: RunIndexRow = { ...indexRow(run), status: "waiting", summary: "ok: waiting on answer", deadline: 1_900_000_000_000 };
        await b.store.putIndex(row);
        expect(await b.store.getIndex(run)).toEqual(row);
        expect((await b.store.listRuns({ scope: row.scope, status: ["waiting"] })).runs.find((r) => r.run === run)?.deadline).toBe(row.deadline);
        // only the deadline moved: a list orders by it, so it is there at once
        const sooner = { ...row, updatedAt: row.updatedAt + 1, deadline: row.deadline! - 60_000 };
        await b.store.putIndex(sooner);
        expect(await b.store.getIndex(run)).toEqual(sooner);
        await b.store.putIndex({ ...sooner, status: "running", summary: undefined, deadline: undefined });
        expect((await b.store.getIndex(run))?.deadline).toBeUndefined();
      });
      it("lists 300 waiting runs in the order a person works through them, the soonest deadline first though it started first", async () => {
        const { b } = await setup();
        const scope = "space_waiting";
        const kinds = ["answer", "event", "job", "time"] as const;
        const t0 = 1_800_000_000_000;
        const rows: RunIndexRow[] = [];
        for (let i = 0; i < 300; i++) {
          const on = kinds[i % 7 === 0 ? 0 : i % 4]!;
          const row = indexRow(runId(), { scope, workflow: i % 2 ? "wf_a" : "wf_b", status: "waiting", startedAt: t0 + i * 1000, updatedAt: t0 + i * 1000 + (i % 5) * 7, summary: `s: waiting on ${on}`, waitingOn: on });
          // a third have no deadline, and some share one, so the ties are broken by the longest wait and then the id
          if (i % 3 !== 1) row.deadline = t0 + 86_400_000 * (1 + ((i * 37) % 11));
          rows.push(row);
        }
        // the oldest-started run is a question that runs out before every other
        rows[0] = { ...rows[0]!, waitingOn: "answer", summary: "s: waiting on answer", deadline: t0 + 60_000 };
        // rows that aren't waiting never show, and one from before rows said what they wait on comes last
        const quiet = indexRow(runId(), { scope, status: "waiting", startedAt: t0 - 5000, updatedAt: t0 - 5000, deadline: t0 + 1 });
        const others = (["running", "done", "failed", "cancelled"] as const).map((status, i) => indexRow(runId(), { scope, status, startedAt: t0 + 400_000 + i, updatedAt: t0 + 400_000 + i }));
        const elsewhere = indexRow(runId(), { scope: "space_other", status: "waiting", waitingOn: "answer", deadline: t0 });
        for (const r of [...rows.slice().reverse(), quiet, ...others, elsewhere]) await b.store.putIndex(r);

        const want = [...rows]
          .sort((x, y) =>
            kinds.indexOf(x.waitingOn!) - kinds.indexOf(y.waitingOn!) || (x.deadline ?? Infinity) - (y.deadline ?? Infinity) || x.updatedAt - y.updatedAt || (x.run < y.run ? -1 : 1))
          .concat(quiet);
        expect(want[0]!.run).toBe(rows[0]!.run);

        // newest started first, 200 at most at a time, never reaches it: the reason for the order
        const newest = await b.store.listRuns({ scope, status: ["waiting"], limit: 200 });
        expect(newest.runs.some((r) => r.run === rows[0]!.run)).toBe(false);

        const first = await b.store.listRuns({ scope, order: "waiting", limit: 20 });
        expect(first.runs.map((r) => r.run)).toEqual(want.slice(0, 20).map((r) => r.run));
        expect(first.runs[0]).toEqual(rows[0]);
        expect(first.cursor).toBeTruthy();

        const all: RunIndexRow[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
          const page = await b.store.listRuns({ scope, order: "waiting", limit: 70, ...(cursor ? { cursor } : {}) });
          all.push(...page.runs);
          cursor = page.cursor;
          pages++;
        } while (cursor);
        expect(pages).toBe(5);
        expect(all.map((r) => r.run)).toEqual(want.map((r) => r.run));

        const some = await b.store.listRuns({ scope, order: "waiting", waitingOn: ["event", "time"], workflow: "wf_a", limit: 500 });
        expect(some.runs.map((r) => r.run)).toEqual(want.filter((r) => (r.waitingOn === "event" || r.waitingOn === "time") && r.workflow === "wf_a").map((r) => r.run));
        expect(some.runs.length).toBeGreaterThan(10);
        expect(some.cursor).toBeUndefined();

        // answered: it leaves the list, and the next one is first
        await b.store.putIndex({ ...rows[0]!, status: "running", updatedAt: t0 + 900_000, summary: undefined, deadline: undefined, waitingOn: undefined });
        expect((await b.store.getIndex(rows[0]!.run))?.waitingOn).toBeUndefined();
        expect((await b.store.listRuns({ scope, order: "waiting", limit: 1 })).runs[0]!.run).toBe(want[1]!.run);
        // a timer that becomes a question moves up among the questions
        const timer = want.filter((r) => r.waitingOn === "time").at(-1)!;
        await b.store.putIndex({ ...timer, updatedAt: timer.updatedAt + 1, waitingOn: "answer", deadline: t0 + 1 });
        expect((await b.store.listRuns({ scope, order: "waiting", limit: 1 })).runs[0]!.run).toBe(timer.run);
      });
      it("puts, gets and replaces a row", async () => {
        const { b } = await setup();
        const run = runId();
        expect(await b.store.getIndex(run)).toBeUndefined();
        const row = indexRow(run);
        await b.store.putIndex(row);
        expect(await b.store.getIndex(run)).toEqual(row);
        const done: RunIndexRow = { ...row, status: "failed", updatedAt: row.updatedAt + 5, endedAt: row.updatedAt + 5, summary: "send[3] failed", steps: 4 };
        await b.store.putIndex(done);
        expect(await b.store.getIndex(run)).toEqual(done);
        await b.store.putIndex({ ...done, status: "running", endedAt: undefined, summary: undefined });
        const back = await b.store.getIndex(run);
        expect(back?.endedAt).toBeUndefined();
        expect(back?.summary).toBeUndefined();
      });

      async function seed(b: Backend) {
        const statuses: RunStatus[] = ["running", "waiting", "done", "failed", "cancelled"];
        const rows: RunIndexRow[] = [];
        for (let i = 0; i < 60; i++) {
          const startedAt = 1_700_000_000_000 + Math.floor(i / 3) * 1000; // ties: three runs per startedAt
          rows.push(
            indexRow(runId(startedAt), {
              scope: i % 4 === 0 && !oneScope ? "space_2" : "space_1",
              workflow: i % 3 === 0 ? "wf_b" : "wf_a",
              status: statuses[i % 5]!,
              startedAt,
              updatedAt: startedAt + 10,
              steps: i,
            }),
          );
        }
        await Promise.all(rows.map((r) => b.store.putIndex(r)));
        return rows;
      }

      async function all(b: Backend, q: Parameters<Backend["store"]["listRuns"]>[0]) {
        const out: RunIndexRow[] = [];
        let cursor: string | undefined;
        for (let pages = 0; pages < 100; pages++) {
          const page = await b.store.listRuns(lq({ ...q, cursor }));
          expect(page.runs.length).toBeLessThanOrEqual(q.limit ?? 50);
          out.push(...page.runs);
          if (!page.cursor) return out;
          cursor = page.cursor;
        }
        throw new Error("listRuns never stopped returning a cursor");
      }

      const newestFirst = (a: RunIndexRow, b: RunIndexRow) => b.startedAt - a.startedAt;

      it("lists newest first, every run once across pages", async () => {
        const { b } = await setup();
        const rows = await seed(b);
        const got = await all(b, { limit: 7 });
        expect(got.map((r) => r.run).sort()).toEqual(rows.map((r) => r.run).sort());
        expect(got).toEqual([...got].sort(newestFirst));
        expect(new Set(got.map((r) => r.run)).size).toBe(rows.length);
        expect(got.find((r) => r.run === rows[5]!.run)).toEqual(rows[5]);
      });

      it("filters by scope, workflow, status and before", async () => {
        const { b } = await setup();
        const rows = await seed(b);
        const check = async (q: Parameters<Backend["store"]["listRuns"]>[0], keep: (r: RunIndexRow) => boolean) => {
          const got = await all(b, { ...q, limit: 9 });
          expect(got.map((r) => r.run).sort()).toEqual(rows.filter(keep).map((r) => r.run).sort());
          expect(got).toEqual([...got].sort(newestFirst));
        };
        await check({ scope: "space_2" }, (r) => r.scope === "space_2");
        await check({ workflow: "wf_b" }, (r) => r.workflow === "wf_b");
        await check({ status: ["failed", "waiting"] }, (r) => r.status === "failed" || r.status === "waiting");
        await check({ status: [] }, () => true);
        const before = 1_700_000_000_000 + 7000;
        await check({ before }, (r) => r.startedAt < before);
        await check(
          { scope: "space_1", workflow: "wf_a", status: ["done", "running"], before },
          (r) => r.scope === "space_1" && r.workflow === "wf_a" && (r.status === "done" || r.status === "running") && r.startedAt < before,
        );
        expect((await b.store.listRuns({ scope: "nowhere" })).runs).toEqual([]);
      });

      it("lists failed runs first with failedFirst, each part newest first", async () => {
        const { b } = await setup();
        const rows = await seed(b);
        const got = await all(b, { failedFirst: true, limit: 5 });
        expect(got).toHaveLength(rows.length);
        const firstOther = got.findIndex((r) => r.status !== "failed");
        expect(firstOther).toBe(rows.filter((r) => r.status === "failed").length);
        expect(got.slice(firstOther).every((r) => r.status !== "failed")).toBe(true);
        expect(got.slice(0, firstOther)).toEqual([...got.slice(0, firstOther)].sort(newestFirst));
        expect(got.slice(firstOther)).toEqual([...got.slice(firstOther)].sort(newestFirst));
        const scoped = await all(b, { failedFirst: true, scope: "space_1", limit: 4 });
        expect(scoped.map((r) => r.run).sort()).toEqual(rows.filter((r) => r.scope === "space_1").map((r) => r.run).sort());
      });

      it("defaults to 50 a page and caps at 500", async () => {
        const { b } = await setup();
        const rows = Array.from({ length: 520 }, (_, i) => indexRow(runId(), { startedAt: 1_700_000_000_000 + i }));
        for (const r of rows) await b.store.putIndex(r);
        expect((await b.store.listRuns(lq({}))).runs).toHaveLength(50);
        expect((await b.store.listRuns(lq({ limit: 10_000 }))).runs).toHaveLength(500);
        const first = await b.store.listRuns(lq({ limit: 3 }));
        expect(first.runs.map((r) => r.run)).toEqual(rows.slice(-3).reverse().map((r) => r.run));
        expect(first.cursor).toBeTypeOf("string");
      });
    });

    describe.skipIf(skip.has("store"))("start keys", () => {
      it("gives a key to its first run and the same run to every later claim", async () => {
        const { b } = await setup();
        const [r1, r2] = [runId(), runId()];
        expect(await b.store.claimStartKey("space_1", "pr-42", r1)).toBe(r1);
        expect(await b.store.claimStartKey("space_1", "pr-42", r2)).toBe(r1);
        expect(await b.store.claimStartKey("space_1", "pr-42", r1)).toBe(r1);
        expect(await b.store.claimStartKey("space_2", "pr-42", r2)).toBe(r2);
        expect(await b.store.claimStartKey("space_1", "pr-43", r2)).toBe(r2);
      });

      it("gives one winner to racing claims", async () => {
        const { b } = await setup();
        const runs = Array.from({ length: 25 }, () => runId());
        const got = await Promise.all(runs.map((r) => b.store.claimStartKey("space_1", "webhook-7", r)));
        expect(new Set(got).size).toBe(1);
        expect(runs).toContain(got[0]);
      });
    });

    describe.skipIf(skip.has("store"))("blobs", () => {
      it("is content-addressed: sha256:<hex>, same bytes give the same ref", async () => {
        const { b } = await setup();
        const data = new TextEncoder().encode(JSON.stringify({ big: "x".repeat(20_000) }));
        const ref = await b.store.putBlob(data);
        expect(ref).toEqual({ blob: `sha256:${await sha256Hex(data)}`, bytes: data.byteLength });
        expect(await b.store.putBlob(data.slice())).toEqual(ref);
        const back = await b.store.getBlob(ref);
        expect(back).toBeInstanceOf(Uint8Array);
        expect(Array.from(back)).toEqual(Array.from(data));
      });

      it("keeps binary, empty and 2 MB blobs, and refuses an unknown ref", async () => {
        const { b } = await setup();
        const bin = Uint8Array.from({ length: 256 }, (_, i) => i);
        const empty = new Uint8Array(0);
        const big = new Uint8Array(2 * 1024 * 1024).map((_, i) => (i * 31) & 255);
        for (const d of [bin, empty, big]) {
          const ref = await b.store.putBlob(d);
          expect(ref.bytes).toBe(d.byteLength);
          const back = await b.store.getBlob(ref);
          expect(back.byteLength).toBe(d.byteLength);
          expect(Buffer.from(back).equals(Buffer.from(d))).toBe(true);
        }
        await expect(b.store.getBlob({ blob: `sha256:${"0".repeat(64)}`, bytes: 3 })).rejects.toThrow();
      });
    });

    describe.skipIf(skip.has("store"))("shared state", () => {
      it("keeps fields per scope and workflow, last write wins", async () => {
        const { b } = await setup();
        expect(await b.store.getSharedState("space_1", "wf_a")).toEqual({});
        await b.store.setSharedState("space_1", "wf_a", "count", 1);
        await b.store.setSharedState("space_1", "wf_a", "seen", { ids: ["a", "b"], last: null });
        await b.store.setSharedState("space_1", "wf_a", "count", 2);
        await b.store.setSharedState("space_1", "wf_b", "count", 9);
        await b.store.setSharedState("space_2", "wf_a", "count", 7);
        await b.store.setSharedState("space_1", "wf_a", "nothing", null);
        expect(await b.store.getSharedState("space_1", "wf_a")).toEqual({ count: 2, seen: { ids: ["a", "b"], last: null }, nothing: null });
        expect(await b.store.getSharedState("space_1", "wf_b")).toEqual({ count: 9 });
        expect(await b.store.getSharedState("space_2", "wf_a")).toEqual({ count: 7 });
      });

      it("keeps a field called __proto__ as an own key with its value", async () => {
        const { b } = await setup();
        await b.store.setSharedState("space_1", "wf_a", "__proto__", { x: 1 });
        const got = await b.store.getSharedState("space_1", "wf_a");
        expect(Object.keys(got)).toEqual(["__proto__"]);
        expect(Object.getOwnPropertyDescriptor(got, "__proto__")?.value).toEqual({ x: 1 });
      });
    });

    describe.skipIf(skip.has("timer"))("timer", () => {
      it("fires a wake at least once, not before its time", async () => {
        const { b, clock, wakes } = await setup();
        const run = runId();
        const at = clock.now() + 150;
        await b.timer.wakeAt(run, at);
        await waitFor(() => wakes.some((w) => w.run === run), 3000, "the wake");
        expect(wakes[0]!.at).toBeGreaterThanOrEqual(at);
      });

      it("replaces the wake when scheduled again, later or sooner", async () => {
        const { b, clock, wakes } = await setup();
        const [later, sooner] = [runId(), runId()];
        const t0 = clock.now();
        await b.timer.wakeAt(later, t0 + 60);
        await b.timer.wakeAt(later, t0 + 400);
        await b.timer.wakeAt(sooner, t0 + 5_000);
        await b.timer.wakeAt(sooner, t0 + 100);
        await waitFor(() => wakes.some((w) => w.run === later), 3000, "the later wake");
        expect(wakes.find((w) => w.run === later)!.at).toBeGreaterThanOrEqual(t0 + 400);
        const s = wakes.find((w) => w.run === sooner);
        expect(s, "the sooner wake").toBeDefined();
        expect(s!.at).toBeLessThan(t0 + 5_000);
        await sleep(200);
        expect(wakes.filter((w) => w.run === later).length).toBeLessThanOrEqual(2);
      });

      it("fires a wake whose time has passed, and keeps runs apart", async () => {
        const { b, clock, wakes } = await setup();
        const runs = [runId(), runId(), runId()];
        await b.timer.wakeAt(runs[0]!, clock.now() - 10_000);
        await b.timer.wakeAt(runs[1]!, clock.now() + 50);
        await b.timer.wakeAt(runs[2]!, clock.now() + 60_000);
        await waitFor(() => runs.slice(0, 2).every((r) => wakes.some((w) => w.run === r)), 3000, "both wakes");
        expect(wakes.some((w) => w.run === runs[2])).toBe(false);
      });

      it("doesn't fire a cleared wake", async () => {
        const { b, clock, wakes } = await setup();
        const [run, other] = [runId(), runId()];
        await b.timer.wakeAt(run, clock.now() + 100);
        await b.timer.wakeAt(other, clock.now() + 200);
        await b.timer.clear(run);
        await b.timer.clear(runId()); // clearing nothing is fine
        await waitFor(() => wakes.some((w) => w.run === other), 3000, "the other wake");
        await sleep(100);
        expect(wakes.some((w) => w.run === run)).toBe(false);
      });

      it("follows the clock it was given", async () => {
        const { b, clock, wakes } = await setup();
        const run = runId();
        await b.timer.wakeAt(run, clock.now() + 3_600_000);
        await sleep(100);
        expect(wakes).toHaveLength(0);
        clock.advance(3_600_000);
        await waitFor(() => wakes.some((w) => w.run === run), 3000, "the wake after the clock moved");
      });
    });

    describe.skipIf(skip.has("lock"))("lock", () => {
      it("lets one writer per run in at a time, and returns what fn returns", async () => {
        const { b } = await setup();
        const run = runId();
        let inside = 0;
        let most = 0;
        const order: number[] = [];
        const got = await Promise.all(
          Array.from({ length: 15 }, (_, i) =>
            b.lock.withRun(run, async () => {
              inside++;
              most = Math.max(most, inside);
              await sleep(2);
              order.push(i);
              inside--;
              return i * 2;
            }),
          ),
        );
        expect(most).toBe(1);
        expect(got).toEqual(Array.from({ length: 15 }, (_, i) => i * 2));
        expect(order.sort((a, c) => a - c)).toEqual(Array.from({ length: 15 }, (_, i) => i));
      });

      it("lets different runs in at the same time", async () => {
        const { b } = await setup();
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const a = b.lock.withRun(runId(), () => gate);
        const other = await Promise.race([b.lock.withRun(runId(), async () => "in"), sleep(2000).then(() => "blocked")]);
        release();
        await a;
        expect(other).toBe("in");
      });

      it("passes fn's error on and lets the next writer in", async () => {
        const { b } = await setup();
        const run = runId();
        await expect(b.lock.withRun(run, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
        await expect(b.lock.withRun(run, () => { throw new Error("sync boom"); })).rejects.toThrow("sync boom");
        expect(await Promise.race([b.lock.withRun(run, async () => "in"), sleep(2000).then(() => "stuck")])).toBe("in");
      });

      it("holds while fn runs longer than a lease", async () => {
        const { b, ctx } = await setup();
        const run = runId();
        let inside = 0;
        let most = 0;
        const slow = () =>
          b.lock.withRun(run, async () => {
            most = Math.max(most, ++inside);
            await sleep(ctx.leaseMs * 2.5);
            inside--;
          });
        await Promise.all([slow(), slow()]);
        expect(most).toBe(1);
      });

      describe.skipIf(!target.spawnLockHolder)("across processes", () => {
        it("keeps another process out while one holds the lock", async () => {
          const { b, ctx } = await setup();
          const run = runId();
          const child = target.spawnLockHolder!(ctx, run, 600);
          try {
            await child.line("held");
            let enteredAt = 0;
            await b.lock.withRun(run, async () => void (enteredAt = Date.now()));
            expect(enteredAt).toBeGreaterThanOrEqual(await child.line("released"));
          } finally {
            child.kill();
          }
        }, 15_000);

        it("keeps the other process out while this one holds it past a lease", async () => {
          const { b, ctx } = await setup();
          const run = runId();
          let releasedAt = 0;
          let child: ReturnType<NonNullable<typeof target.spawnLockHolder>> | undefined;
          try {
            await b.lock.withRun(run, async () => {
              child = target.spawnLockHolder!(ctx, run, 0);
              await sleep(ctx.leaseMs * 3);
              releasedAt = Date.now();
            });
            expect(await child!.line("held")).toBeGreaterThanOrEqual(releasedAt);
          } finally {
            child?.kill();
          }
        }, 15_000);

        it("lets go of a holder that crashed, once its lease runs out", async () => {
          const { b, ctx } = await setup();
          const run = runId();
          const child = target.spawnLockHolder!(ctx, run, Infinity);
          await child.line("held");
          child.kill();
          await child.exited;
          const t0 = Date.now();
          await b.lock.withRun(run, async () => {});
          expect(Date.now() - t0).toBeLessThan(ctx.leaseMs * 4 + 1000);
        }, 15_000);
      });
    });

    describe.skipIf(skip.has("limiter"))("limiter", () => {
      it("allows at most `concurrent` at once per scope and type", async () => {
        const { b, clock } = await setup();
        const a1 = await b.limiter.acquire("space_1", "test.conc");
        const a2 = await b.limiter.acquire("space_1", "test.conc");
        const a3 = await b.limiter.acquire("space_1", "test.conc");
        expect(a1.ok && a2.ok).toBe(true);
        expect(a3.ok).toBe(false);
        if (!a3.ok) expect(a3.retryAt).toBeGreaterThan(clock.now() - 1);
        expect((await b.limiter.acquire("space_2", "test.conc")).ok).toBe(true);
        expect((await b.limiter.acquire("space_1", "test.rate")).ok).toBe(true);
        if (a1.ok) await a1.release();
        const a4 = await b.limiter.acquire("space_1", "test.conc");
        expect(a4.ok).toBe(true);
        if (a1.ok) await a1.release(); // twice is harmless
        expect((await b.limiter.acquire("space_1", "test.conc")).ok).toBe(false);
      });

      it("gives exactly `concurrent` slots to racing acquires", async () => {
        const { b } = await setup();
        const got = await Promise.all(Array.from({ length: 20 }, () => b.limiter.acquire("space_1", "test.conc")));
        expect(got.filter((g) => g.ok)).toHaveLength(2);
      });

      it("allows at most `perMinute` starts a minute, and says when the next is allowed", async () => {
        const { b, clock } = await setup();
        const t0 = clock.now();
        for (let i = 0; i < 3; i++) {
          const g = await b.limiter.acquire("space_1", "test.rate");
          expect(g.ok).toBe(true);
          if (g.ok) await g.release(); // releasing doesn't give back a start
        }
        const no = await b.limiter.acquire("space_1", "test.rate");
        expect(no.ok).toBe(false);
        if (!no.ok) {
          expect(no.retryAt).toBeGreaterThan(t0);
          expect(no.retryAt).toBeLessThanOrEqual(clock.now() + 60_000);
          clock.advance(no.retryAt - clock.now() + 1);
        }
        expect((await b.limiter.acquire("space_1", "test.rate")).ok).toBe(true);
        expect((await b.limiter.acquire("space_2", "test.rate")).ok).toBe(true);
      });

      it("applies both limits, and leaves types with no limit alone", async () => {
        const { b, clock } = await setup();
        const g1 = await b.limiter.acquire("space_1", "test.both");
        expect(g1.ok).toBe(true);
        expect((await b.limiter.acquire("space_1", "test.both")).ok).toBe(false);
        if (g1.ok) await g1.release();
        const g2 = await b.limiter.acquire("space_1", "test.both");
        expect(g2.ok).toBe(true);
        if (g2.ok) await g2.release();
        const g3 = await b.limiter.acquire("space_1", "test.both");
        expect(g3.ok).toBe(false);
        if (!g3.ok) expect(g3.retryAt).toBeGreaterThan(clock.now());
        const free = await Promise.all(Array.from({ length: 50 }, () => b.limiter.acquire("space_1", "test.free")));
        expect(free.every((g) => g.ok)).toBe(true);
      });

      it("uses the \"*\" limit for types not named", async () => {
        const { b } = await setup({ "*": { concurrent: 1 } });
        expect((await b.limiter.acquire("space_1", "any.type")).ok).toBe(true);
        expect((await b.limiter.acquire("space_1", "any.type")).ok).toBe(false);
        expect((await b.limiter.acquire("space_1", "other.type")).ok).toBe(true);
      });

      it("looks a type up by own key: types called constructor and toString have the \"*\" limit", async () => {
        const { b } = await setup({ "*": { concurrent: 1 } });
        for (const type of ["constructor", "toString"]) {
          expect((await b.limiter.acquire("space_1", type)).ok, type).toBe(true);
          expect((await b.limiter.acquire("space_1", type)).ok, type).toBe(false);
        }
      });
    });
  });
}
