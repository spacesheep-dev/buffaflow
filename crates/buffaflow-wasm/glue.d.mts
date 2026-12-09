// Types for glue.mjs, for a Worker written in TypeScript.
export interface Io {
  now(): number;
  random(bytes: Uint8Array): void;
  nodeType(name: string): unknown;
  append(run: string, lines: string, expectSeq: number): number;
  readLines(run: string, afterSeq: number, limit: number): string;
  lastSeq(run: string): number;
  putIndex(row: string): void;
  getIndex(run: string): string | undefined;
  putBlob(ref: string, bytes: Uint8Array): void;
  getBlob(ref: string): Uint8Array | undefined;
}

export interface Glue {
  exports: WebAssembly.Exports;
  /** One request, one answer (README.md, "The answer"). `forIo`: not needed by new, drop, check, timeouts, flow_node_types, node_types_from. */
  call(forIo: Io | undefined, request: unknown): unknown;
}

export function instantiate(module: WebAssembly.Module): Glue;
