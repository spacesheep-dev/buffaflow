// The deployed bundle of each engine build, as `wrangler deploy --dry-run` makes it, and what of core is in it.
//   node bench/bundle.ts            both builds: ENGINE = "ts" (default) and "wasm" (--env wasm)
// Fails when the wasm build carries any of the TS engine: it must leave the Worker whole, or the build ships both cores.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

/** core's modules that are the engine (and its test helpers): none may reach the wasm build. */
const TS_ENGINE = ["engine", "plan", "check", "state", "refs", "telemetry", "memory", "testing"];

interface Build {
  name: string;
  raw: number;
  gz: number;
  core: Record<string, number>;
  files: string[];
}

function build(name: string, env: string[]): Build {
  const out = mkdtempSync(join(tmpdir(), `bf-bundle-${name}-`));
  const meta = join(out, "meta.json");
  const log = execFileSync("npx", ["wrangler", "deploy", "--dry-run", ...env, "--outdir", out, "--metafile", meta], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const m = /Total Upload: ([\d.]+) KiB \/ gzip: ([\d.]+) KiB/.exec(log);
  // What is uploaded: every file in the out dir but the source map and the metafile. gzip -9 as a check on wrangler's number.
  const files = readdirSync(out).filter((f) => !f.endsWith(".map") && f !== "meta.json" && f !== "README.md");
  const raw = files.reduce((n, f) => n + statSync(join(out, f)).size, 0);
  const gz = files.reduce((n, f) => n + gzipSync(readFileSync(join(out, f)), { level: 9 }).length, 0);
  const metafile = JSON.parse(readFileSync(meta, "utf8")) as { outputs: Record<string, { entryPoint?: string; inputs: Record<string, { bytesInOutput: number }> }> };
  const entry = Object.values(metafile.outputs).find((o) => o.entryPoint)!;
  const core: Record<string, number> = {};
  for (const [path, v] of Object.entries(entry.inputs)) {
    const hit = /(?:^|\/)core\/src\/([\w-]+)\.ts$/.exec(path);
    if (hit && v.bytesInOutput > 0) core[hit[1]!] = v.bytesInOutput;
  }
  return { name, raw: m ? Number(m[1]) : raw / 1024, gz: m ? Number(m[2]) : gz / 1024, core, files };
}

const builds = [build("ts", []), build("wasm", ["--env", "wasm"])];
const kib = (n: number) => (n / 1024).toFixed(1);
for (const b of builds) {
  console.log(`${b.name.padEnd(4)}  ${b.raw.toFixed(2)} KiB  gzip ${b.gz.toFixed(2)} KiB  (wrangler's numbers; files: ${b.files.join(", ")})`);
  console.log(`      core: ${Object.entries(b.core).sort((x, y) => y[1] - x[1]).map(([f, n]) => `${f} ${kib(n)}`).join(", ")}`);
}
const leaked = Object.keys(builds[1]!.core).filter((f) => TS_ENGINE.includes(f));
if (leaked.length) {
  console.error(`the wasm build carries the TS engine: ${leaked.join(", ")}`);
  process.exit(1);
}
console.log("wasm build: no TS engine module in it");
