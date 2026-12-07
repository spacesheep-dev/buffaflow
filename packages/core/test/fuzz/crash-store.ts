import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConflictError } from "../../src/contract.ts";
import type {
  BlobRef, JournalEntry, Json, ListRunsQuery, NewEntry, RunId, RunIndexRow, RunStore,
} from "../../src/contract.ts";

export function readJson<T>(path: string, initial: T): T {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as T : initial;
}

export function writeJson(path: string, value: unknown): void {
  const next = path + ".next";
  writeFileSync(next, JSON.stringify(value));
  renameSync(next, path);
}

interface Snapshot {
  journal: JournalEntry[];
  appendEnds: number[];
  index?: RunIndexRow;
  startKeys: Record<string, RunId>;
  shared: Record<string, Record<string, Json>>;
  blobs: Record<string, string>;
}

/** A single-run store for process-crash tests. Each write replaces one complete snapshot. */
export class CrashStore implements RunStore {
  readonly #path: string;
  readonly #run: RunId;
  readonly #data: Snapshot;

  constructor(directory: string, run: RunId) {
    this.#path = join(directory, "run.json");
    this.#run = run;
    this.#data = readJson<Snapshot>(this.#path, { journal: [], appendEnds: [], startKeys: {}, shared: {}, blobs: {} });
  }

  #checkRun(run: RunId): void {
    if (run !== this.#run) throw new Error(`Unexpected run ${run}`);
  }

  #save(): void { writeJson(this.#path, this.#data); }

  get appendEnds(): readonly number[] { return [...this.#data.appendEnds]; }

  async append(run: RunId, entries: NewEntry[], expectSeq: number): Promise<number> {
    this.#checkRun(run);
    const actual = this.#data.journal.length;
    if (actual !== expectSeq) throw new ConflictError(run, expectSeq, actual);
    this.#data.journal.push(...entries.map((entry, index) => ({ ...entry, seq: actual + index + 1 })));
    this.#data.appendEnds.push(this.#data.journal.length);
    this.#save();
    return this.#data.journal.length;
  }

  async read(run: RunId, afterSeq = 0, limit?: number): Promise<JournalEntry[]> {
    this.#checkRun(run);
    return structuredClone(this.#data.journal.slice(afterSeq, limit === undefined ? undefined : afterSeq + limit));
  }

  async lastSeq(run: RunId): Promise<number> {
    this.#checkRun(run);
    return this.#data.journal.length;
  }

  async putIndex(row: RunIndexRow): Promise<void> {
    this.#checkRun(row.run);
    this.#data.index = row;
    this.#save();
  }

  async getIndex(run: RunId): Promise<RunIndexRow | undefined> {
    this.#checkRun(run);
    return structuredClone(this.#data.index);
  }

  async listRuns(query: ListRunsQuery): Promise<{ runs: RunIndexRow[] }> {
    const row = this.#data.index;
    if (!row || query.limit === 0 ||
        (query.scope !== undefined && row.scope !== query.scope) ||
        (query.workflow !== undefined && row.workflow !== query.workflow) ||
        (query.status && !query.status.includes(row.status)) ||
        (query.before !== undefined && row.startedAt >= query.before)) return { runs: [] };
    return { runs: [structuredClone(row)] };
  }

  async claimStartKey(scope: string, startKey: string, run: RunId): Promise<RunId> {
    this.#checkRun(run);
    const key = JSON.stringify([scope, startKey]);
    this.#data.startKeys[key] ??= run;
    this.#save();
    return this.#data.startKeys[key];
  }

  async putBlob(data: Uint8Array): Promise<BlobRef> {
    const blob = "sha256:" + createHash("sha256").update(data).digest("hex");
    this.#data.blobs[blob] = Buffer.from(data).toString("base64");
    this.#save();
    return { blob, bytes: data.byteLength };
  }

  async getBlob(ref: BlobRef): Promise<Uint8Array> {
    const encoded = this.#data.blobs[ref.blob];
    if (encoded === undefined) throw new Error(`Missing blob ${ref.blob}`);
    return Buffer.from(encoded, "base64");
  }

  async getSharedState(scope: string, workflow: string): Promise<Record<string, Json>> {
    return structuredClone(this.#data.shared[JSON.stringify([scope, workflow])] ?? {});
  }

  async setSharedState(scope: string, workflow: string, field: string, value: Json): Promise<void> {
    const key = JSON.stringify([scope, workflow]);
    this.#data.shared[key] = { ...this.#data.shared[key], [field]: value };
    this.#save();
  }
}
