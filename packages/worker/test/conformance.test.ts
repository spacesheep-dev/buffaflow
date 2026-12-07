// The Worker's store through the tests every RunStore must pass. A run's journal, blobs and index row live in
// that run's Durable Object; the list, start keys and shared state live in its scope's IndexObject. This adapter
// sends each call where the Worker itself would. Not run here: the timer (the object's alarm), the lock (the
// object itself) and the limiter (its own tests), and listing across scopes, which the Worker doesn't have.
import { env } from "cloudflare:workers";
import { ConflictError, type RunId, type RunIndexRow, type RunStore } from "@graph-engine/core";
import { runConformance } from "../../conformance/src/index.ts";
import type { Remote } from "../src/env.ts";
import type { IndexObject } from "../src/index-object.ts";
import { runObject } from "./helpers.ts";

let opened = 0;

function workerStore(): RunStore {
  // A fresh, empty backend per test: its own scopes and its own object for blobs.
  const mark = `c${Date.now().toString(36)}${++opened}`;
  const sc = (scope: string) => `${mark}.${scope}`;
  const back = (row: RunIndexRow): RunIndexRow => ({ ...row, scope: row.scope.slice(mark.length + 1) });
  const index = (scope: string) => env.INDEX.getByName(sc(scope)) as unknown as Remote<IndexObject>;
  const call = async <T>(run: RunId, method: string, args: unknown[]): Promise<T> => {
    const r = await runObject(run).testStore(method, args);
    if (r.conflict) throw new ConflictError(run, r.conflict.expected, r.conflict.actual);
    return r.value as T;
  };
  const blobs = `${mark}-blobs`;
  return {
    append: (run, entries, expectSeq) => call(run, "append", [run, entries, expectSeq]),
    read: (run, afterSeq, limit) => call(run, "read", [run, afterSeq, limit]),
    lastSeq: (run) => call(run, "lastSeq", [run]),
    putIndex: (row) => call(row.run, "putIndex", [{ ...row, scope: sc(row.scope) }]),
    getIndex: async (run) => {
      const row = await call<RunIndexRow | undefined>(run, "getIndex", [run]);
      return row && back(row);
    },
    listRuns: async (q) => {
      if (!q.scope) throw new Error("listRuns needs a scope");
      const page = (await index(q.scope).listRuns({ ...q, scope: sc(q.scope) })) as { runs: RunIndexRow[]; cursor?: string };
      return { ...page, runs: page.runs.map(back) };
    },
    claimStartKey: (scope, startKey, run) => index(scope).claimStartKey(startKey, run) as Promise<RunId>,
    putBlob: (data) => call(blobs, "putBlob", [data]),
    getBlob: (ref) => call(blobs, "getBlob", [ref]),
    getSharedState: (scope, workflow) => index(scope).getSharedState(workflow) as Promise<Record<string, never>>,
    setSharedState: async (scope, workflow, field, value) => {
      await index(scope).setSharedState(workflow, field, value);
    },
  };
}

runConformance({
  name: "worker (Durable Objects)",
  async open() {
    return { store: workerStore(), close: async () => {} };
  },
  skip: ["timer", "lock", "limiter"],
  listNeedsScope: true,
});
