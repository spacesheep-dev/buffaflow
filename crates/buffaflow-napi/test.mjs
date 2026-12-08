// The Node addon, checked: one golden journal byte for byte, and one run whose host steps are a JS function.
//   cd crates && cargo build -p buffaflow-napi && node buffaflow-napi/test.mjs
// The addon is cargo's library under another name: --lib <file> says where (default: the debug build).
import assert from "node:assert/strict";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const at = process.argv.indexOf("--lib");
const ext = process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so";
const lib = at > 0 ? process.argv[at + 1] : `${here}../target/debug/${process.platform === "win32" ? "" : "lib"}buffaflow_napi.${ext}`;
assert.ok(existsSync(lib), `no ${lib}: cargo build -p buffaflow-napi`);
copyFileSync(lib, `${here}buffaflow.node`); // Node loads an addon only from a .node file
const native = createRequire(import.meta.url)("./buffaflow.node");
const read = (path) => readFileSync(`${here}../../testdata/${path}`, "utf8");

// 1. A golden: the fixture's journal is the golden file's bytes.
const journal = native.runFixtureJournal("join_any", read("graphs/join_any.json"), read("graphs/join_any.host.json"));
assert.equal(journal, read("golden/join_any.jsonl"));
console.log(`✓ golden join_any: ${journal.split("\n").length - 2} entries, byte for byte`);

// 2. Host steps in JS: each of the graph's three actions is answered by this function.
const seen = [];
const out = JSON.parse(
  native.runGraph(read("graphs/join_any.json"), JSON.stringify({ n: 1 }), "{}", (request) => {
    const req = JSON.parse(request);
    seen.push(req.step);
    return JSON.stringify({ done: { outputs: { by: "node", step: req.step, attempt: req.attempt } } });
  }),
);
assert.equal(out.status, "done");
assert.deepEqual(seen.sort(), ["after", "fast", "slow"]);
const entries = out.journal.trim().split("\n").slice(1).map((l) => JSON.parse(l));
assert.deepEqual(entries.find((e) => e.type === "step_done" && e.step === "after").outputs, { by: "node", step: "after", attempt: 1 });
console.log(`✓ host steps in JS: ${seen.length} steps answered, run ${out.status}, ${entries.length} entries`);

// 3. What the function throws comes back as the call's error.
assert.throws(() => native.runGraph(read("graphs/join_any.json"), "{}", "{}", () => { throw new Error("no such tool"); }), /no such tool/);
console.log("✓ a throwing step: the error is rethrown");
