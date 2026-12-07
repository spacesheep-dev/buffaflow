import type { ChildProcess } from "node:child_process";
import type { Clock, Json, Lock, NewEntry, RunId, RunIndexRow, RunStatus } from "@graph-engine/core";
import type { LockHolder } from "./types.ts";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Real time plus an offset tests move forward, so timers and limiters can be driven without waiting. */
export class TestClock implements Clock {
  offset = 0;
  now(): number {
    return Date.now() + this.offset;
  }
  advance(ms: number): void {
    this.offset += ms;
  }
}

let runCounter = 0;
/** A fresh run id: "run_" + 26 chars, sortable by time. */
export function runId(at = Date.now()): RunId {
  runCounter = (runCounter + 1) % 1e8;
  const t = at.toString(36).padStart(10, "0");
  const n = runCounter.toString(36).padStart(6, "0");
  const r = Math.random().toString(36).slice(2, 12).padEnd(10, "0");
  return `run_${t}${n}${r}`;
}

/** A realistic mix of journal entries: a run_started then step_started/step_done pairs. */
export function sampleEntries(run: RunId, n: number, at = 1_700_000_000_000): NewEntry[] {
  const out: NewEntry[] = [];
  for (let i = 0; i < n; i++) {
    const t = at + i;
    if (i === 0) {
      out.push({
        type: "run_started",
        at: t,
        format: 1,
        run,
        scope: "space_1",
        graph: { version: "v1", nodes: [{ id: "a", type: "test.echo" }], wires: [] },
        input: { hello: "world" },
        nodeTypes: { "test.echo": "1" },
      });
    } else if (i % 2 === 1) {
      const step = `s${i >> 1}`;
      out.push({ type: "step_started", at: t, step, node: "a", input: { n: i, text: "x".repeat(40) }, key: `${run}/${step}`, attempt: 1 });
    } else {
      const step = `s${(i - 1) >> 1}`;
      out.push({ type: "step_done", at: t, step, outputs: { n: i, ok: true, list: [1, 2, 3] }, port: "then", next: [`s${i >> 1}`] });
    }
  }
  return out;
}

export function indexRow(run: RunId, over: Partial<RunIndexRow> = {}): RunIndexRow {
  return {
    run,
    scope: "space_1",
    workflow: "wf_a",
    graphVersion: "v1",
    status: "running" as RunStatus,
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    steps: 0,
    ...over,
  };
}

/** Wait until check() is true, polling; throws after timeoutMs. */
export async function waitFor(check: () => boolean, timeoutMs: number, what = "condition"): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await sleep(5);
  }
}

/** Run inside a lock-holder child: take the lock, print `held <ms>`, hold, print `released <ms>`. */
export async function holdLock(lock: Lock, run: RunId, holdMs: number): Promise<void> {
  await lock.withRun(run, async () => {
    process.stdout.write(`held ${Date.now()}\n`);
    await sleep(Number.isFinite(holdMs) ? holdMs : 2 ** 31 - 1);
    // Printed inside the lock: anything that takes it next must see a later time.
    process.stdout.write(`released ${Date.now()}\n`);
  });
}

/** Wrap a child process that runs holdLock and prints its lines on stdout. */
export function lockHolderFromChild(child: ChildProcess): LockHolder {
  const seen = new Map<string, number>();
  const waiters = new Map<string, Array<(ms: number) => void>>();
  let buf = "";
  let stderr = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      const [kind, ms] = line.split(" ");
      if (kind === "held" || kind === "released") {
        seen.set(kind, Number(ms));
        for (const w of waiters.get(kind) ?? []) w(Number(ms));
        waiters.delete(kind);
      }
    }
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (c: string) => (stderr += c));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code: number | null) => resolve(code)));
  return {
    line(kind) {
      const got = seen.get(kind);
      if (got !== undefined) return Promise.resolve(got);
      return new Promise<number>((resolve, reject) => {
        waiters.set(kind, [...(waiters.get(kind) ?? []), resolve]);
        void exited.then((code) => {
          if (!seen.has(kind)) reject(new Error(`lock holder exited (${code}) before "${kind}": ${stderr.slice(-2000)}`));
        });
      });
    },
    kill() {
      child.kill("SIGKILL");
    },
    exited,
  };
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const jsonClone = <T extends Json>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
