// replay against the core's golden journals: each is rebuilt in memory and must come out entry for entry the same.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseJournal, replay } from "../src/replay.ts";
import type { Fixtures } from "../src/host.ts";
import { cli, runIdIn, tmp } from "./helpers.ts";

const root = resolve(import.meta.dirname, "../../..");
const goldens = readdirSync(join(root, "testdata/golden")).filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -6));
// big_blob's journal keeps only its blobs' refs, and no runs file comes with it to read them from.
const needsBlobs = new Set(["big_blob"]);

describe("replay of every golden journal", () => {
  for (const name of goldens.filter((n) => !needsBlobs.has(n))) {
    it(name, async () => {
      const hostFile = join(root, "testdata/graphs", `${name}.host.json`);
      const host = existsSync(hostFile) ? (JSON.parse(readFileSync(hostFile, "utf8")) as Fixtures) : undefined;
      const r = await replay(parseJournal(readFileSync(join(root, "testdata/golden", `${name}.jsonl`), "utf8")), host ? { host } : {});
      expect(r.diff, JSON.stringify(r.diff)).toBeUndefined();
      expect(r.matched).toBe(r.expected);
    });
  }
});

describe("replay with big values", () => {
  it("reads blobs back from the runs file with --db", { timeout: 20_000 }, async () => {
    const dir = tmp();
    const db = join(dir, "runs.sqlite");
    writeFileSync(
      join(dir, "graph.json"),
      JSON.stringify({
        version: "1",
        nodes: [{ id: "ev", type: "demo.start" }, { id: "make", type: "demo.make" }, { id: "use", type: "demo.use" }],
        wires: [
          { from: { node: "ev", port: "then" }, to: { node: "make", port: "run" } },
          { from: { node: "make", port: "then" }, to: { node: "use", port: "run" } },
          { from: { node: "make", port: "text" }, to: { node: "use", port: "text" } },
        ],
      }),
    );
    writeFileSync(join(dir, "fixtures.json"), JSON.stringify({ steps: { make: { done: { outputs: { text: "x".repeat(40_000) } } }, use: { echo: true } } }));
    const ran = await cli("run", join(dir, "graph.json"), "--db", db, "--input", JSON.stringify({ big: "y".repeat(20_000) }));
    const run = runIdIn(ran.out)!;
    expect(ran.out).toContain("■ run done");
    const file = join(dir, "run.jsonl");
    writeFileSync(file, (await cli("export", run, "--db", db)).out);
    expect(readFileSync(file, "utf8")).toContain('"blob":"sha256:');
    const without = await cli("replay", file);
    expect(without.code).toBe(2);
    expect(without.err).toContain("--db");
    const withDb = await cli("replay", file, "--db", db);
    expect(withDb.out, withDb.err).toContain("✓");
  });
});

describe("replay of side-by-side steps", () => {
  it("replays steps that ended out of the order they started in", { timeout: 20_000 }, async () => {
    const dir = tmp();
    const db = join(dir, "runs.sqlite");
    // a starts first and ends last; c ends at once; b ends between them, so b2 starts before a ends.
    const fixtures = JSON.parse(readFileSync(join(root, "testdata/graphs/parallel_join.host.json"), "utf8")) as Fixtures;
    fixtures.steps = { ...fixtures.steps, a: { ...(fixtures.steps!.a as object), delay: "400ms" } as never, b: { done: { outputs: {} }, delay: "150ms" } };
    writeFileSync(join(dir, "fixtures.json"), JSON.stringify(fixtures));
    const ran = await cli("run", join(root, "testdata/graphs/parallel_join.json"), "--db", db, "--host", join(dir, "fixtures.json"));
    expect(ran.out, ran.err).toContain("■ run done");
    const file = join(dir, "run.jsonl");
    writeFileSync(file, (await cli("export", runIdIn(ran.out)!, "--db", db)).out);
    const ended = parseJournal(readFileSync(file, "utf8")).entries.flatMap((e) => (e.type === "step_done" && ["a", "b", "c"].includes(e.step) ? [e.step] : []));
    expect(ended).toEqual(["c", "b", "a"]);
    const r = await cli("replay", file, "--db", db);
    expect(r.out, r.err).toContain("✓");
    expect(r.code).toBe(0);
  });
});
