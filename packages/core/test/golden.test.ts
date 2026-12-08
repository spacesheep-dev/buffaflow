// Every graph in testdata/graphs is run with its canned host and compared with its golden journal.
// UPDATE_GOLDEN=1 pnpm golden rewrites the goldens: read the diff before committing it.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createEngine, createMemoryBackend, replay, runFixture, testNodeTypes, type Graph, type HostFile, type JournalEntry } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../testdata/", import.meta.url));
const names = readdirSync(root + "graphs").filter((f) => f.endsWith(".json") && !f.endsWith(".host.json")).map((f) => f.slice(0, -5)).sort();
const load = (name: string) => ({
  name,
  graph: JSON.parse(readFileSync(`${root}graphs/${name}.json`, "utf8")) as Graph,
  host: JSON.parse(readFileSync(`${root}graphs/${name}.host.json`, "utf8")) as HostFile,
});

describe("golden journals", () => {
  it("has at least 15 graphs", () => expect(names.length).toBeGreaterThanOrEqual(15));

  for (const name of names) {
    it(name, async () => {
      const fx = load(name);
      const batches: number[] = [];
      const r = await runFixture(fx, { onAppend: (_run, entries) => batches.push(entries.length) });
      const path = `${root}golden/${name}.jsonl`;
      if (process.env.UPDATE_GOLDEN || !existsSync(path)) {
        if (!process.env.UPDATE_GOLDEN) throw new Error(`no golden for ${name}: run UPDATE_GOLDEN=1 pnpm golden`);
        writeFileSync(path, r.journal);
      }
      // Byte for byte (docs/semantics.md, 8), compared a line at a time so a failure shows the line.
      expect(r.journal.split("\n")).toEqual(readFileSync(path, "utf8").split("\n"));

      // seq runs 1, 2, 3… and every append was counted
      r.entries.forEach((e, i) => expect(e.seq).toBe(i + 1));
      expect(batches.reduce((a, b) => a + b, 0)).toBe(r.entries.length);

      // the same graph and host again give the same journal, byte for byte
      expect((await runFixture(fx)).journal).toBe(r.journal);

      // no step was sent to the host twice for the same attempt, unless it was resumed or the engine restarted
      const restarts = (fx.host.script ?? []).some((s) => "restart" in s);
      if (!restarts) {
        const seen = new Set<string>();
        for (const c of r.host.calls) {
          const k = `${c.key}#${c.attempt}#${c.resume ? JSON.stringify(c.resume) : ""}`;
          expect(seen.has(k), `called twice: ${k}`).toBe(false);
          seen.add(k);
        }
      }
    });

    it(`${name}: replay rebuilds the same run without calling the host`, async () => {
      const fx = load(name);
      const r = await runFixture(fx);
      const lines = readFileSync(`${root}golden/${name}.jsonl`, "utf8").trimEnd().split("\n");
      const entries = lines.slice(1).map((l) => JSON.parse(l) as JournalEntry);

      // A fresh engine over a store holding only the golden journal: its view equals the live engine's.
      const b = createMemoryBackend();
      await b.store.append(r.run, entries, 0);
      for (const m of lines.join("\n").matchAll(/\{"blob":"(sha256:[0-9a-f]{64})","bytes":(\d+)\}/g)) {
        await b.store.putBlob(await r.backend.store.getBlob({ blob: m[1]!, bytes: Number(m[2]) }));
      }
      let hostCalls = 0;
      const engine = createEngine({ ...b, host: { nodeType: testNodeTypes(fx.host.nodeTypes), runStep: () => (hostCalls++, new Promise(() => {})) } });
      const live = (await r.engine.getRun(r.run))!;
      const replayed = (await engine.getRun(r.run))!;
      expect(replayed.steps).toEqual(live.steps);
      expect(replayed.lastSeq).toBe(live.lastSeq);
      expect(replayed.index.status).toBe(live.index.status);
      expect(replayed.index.steps).toBe(live.index.steps);
      expect(hostCalls).toBe(0);

      // And replay() with no node types at all gives the same steps and status.
      const st = replay(entries)!;
      expect(st.seq).toBe(entries.length);
      expect([...st.steps.keys()].sort()).toEqual(live.steps.filter((s) => s.status !== "not_run").map((s) => s.step).sort());
    });
  }
});
