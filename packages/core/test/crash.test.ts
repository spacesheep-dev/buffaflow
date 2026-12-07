// Kill the engine at every append of every test graph, before the write and after it; a new engine wakes the run.
// The journal must come out exactly as it does with no crash, and no step may be lost or journaled twice.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runFixture, type Graph, type HostFile } from "../src/index.ts";

const root = fileURLToPath(new URL("../../../testdata/", import.meta.url));
const names = readdirSync(root + "graphs").filter((f) => f.endsWith(".json") && !f.endsWith(".host.json")).map((f) => f.slice(0, -5)).sort();
const parse = (jsonl: string) => jsonl.trimEnd().split("\n").slice(1).map((l) => JSON.parse(l) as unknown);

describe("a crash at any append", () => {
  for (const name of names) {
    it(name, async () => {
      const fx = {
        name,
        graph: JSON.parse(readFileSync(`${root}graphs/${name}.json`, "utf8")) as Graph,
        host: JSON.parse(readFileSync(`${root}graphs/${name}.host.json`, "utf8")) as HostFile,
      };
      // The crash runs start with a start key (so a start that died can be started again): so does the clean one.
      fx.host.startKey ??= `fixture:${name}`;
      const clean = await runFixture(fx);
      const want = parse(clean.journal);
      expect(clean.appends).toBeGreaterThan(0);
      let crashes = 0;
      const hangs = JSON.stringify(fx.host.steps ?? {}).includes('"hang"');
      for (let n = 1; n <= clean.appends + 1; n++) {
        for (const when of ["before", "after"] as const) {
          const r = await runFixture(fx, { crash: { atAppend: n, when } });
          if (r.crashed) crashes++;
          // A limiter isn't journaled: a start the dead engine was granted is spent, so later starts move in time.
          const strip = (entries: unknown[]) => (fx.host.limits ? entries.map((e) => ({ ...(e as object), at: 0 })) : entries);
          // A call that hangs and dies with its engine is "interrupted", not "timed out": it is run again at once,
          // so the journal differs in that one attempt. The run must still end the same way.
          if (!hangs) expect(strip(parse(r.journal)), `crash ${when} append ${n}`).toEqual(strip(want));
          const row = await r.backend.store.getIndex(r.run);
          const cleanRow = await clean.backend.store.getIndex(clean.run);
          expect(row?.status, `index after crash ${when} append ${n}`).toBe(cleanRow?.status);
          expect(row?.steps).toBe(cleanRow?.steps);
          expect(row?.workflow, `workflow after crash ${when} append ${n}`).toBe(name);
        }
      }
      expect(crashes).toBeGreaterThanOrEqual(clean.appends * 2 - 2);
    });
  }
});
