// Measure every store and write RESULTS.md beside this package: node packages/conformance/bench/run.ts
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import * as core from "@graph-engine/core";
import { benchStore, resultsTable, type BenchResult, type BenchTarget } from "../src/bench.ts";
import { openSqlite } from "../../store-sqlite/src/index.ts";
import { openPostgres } from "../../store-postgres/src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "ge-bench-"));
let n = 0;
const targets: BenchTarget[] = [];

// The memory store, once the core has one.
const mem = (core as Record<string, unknown>).createMemoryStore ?? (core as Record<string, unknown>).memoryStore;
if (typeof mem === "function") {
  targets.push({ name: "memory", open: async () => ({ store: (mem as () => core.RunStore)(), close: async () => {} }) });
}
targets.push(
  { name: "sqlite (file, WAL, synchronous=NORMAL)", open: async () => openSqlite(join(dir, `b${++n}.sqlite`)) },
  { name: "sqlite (file, WAL, synchronous=FULL)", open: async () => openSqlite(join(dir, `b${++n}.sqlite`), { durability: "full" }) },
  {
    name: "postgres (PGlite, in-process)",
    async open() {
      const db = await PGlite.create();
      const b = await openPostgres(db);
      return { store: b.store, close: async () => (await b.close(), await db.close()) };
    },
  },
);

const only = process.argv[2];
const results: BenchResult[] = [];
for (const t of targets) {
  if (only && !t.name.includes(only)) continue;
  process.stderr.write(`${t.name}… `);
  const r = await benchStore(t);
  results.push(r);
  process.stderr.write(`${Math.round(r.appendsPerSec)} appends/s, replay ${r.replay10k.median.toFixed(1)} ms\n`);
}
rmSync(dir, { recursive: true, force: true });

const table = resultsTable(results);
console.log(table);
if (!only) {
  // RESULTS.md is written by hand around the numbers: only the block between the markers is replaced.
  const file = new URL("../RESULTS.md", import.meta.url);
  const machine = `${process.platform} ${process.arch}, Node ${process.version}`;
  const block = `<!-- bench -->\nMeasured on ${machine}, ${new Date().toISOString().slice(0, 10)}.\n\n${table}\n<!-- /bench -->`;
  let md = existsSync(file) ? readFileSync(file, "utf8") : "# Store results\n\n<!-- bench -->\n<!-- /bench -->\n";
  md = md.replace(/<!-- bench -->[\s\S]*<!-- \/bench -->/, block);
  writeFileSync(file, md);
}
