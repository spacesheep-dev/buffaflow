// The JS side of the module's raw ABI (README.md): requests and answers as JSON text in the module's memory, and the
// imports handed to it. No dependencies: a Worker imports this next to the .wasm.
//
//   const core = instantiate(module);              // a WebAssembly.Module; one instance per isolate
//   const answer = core.call(io, { op: "start", handle, req });
//
// `io` is the side of one run object, used by the imports for as long as that call runs (a call never awaits):
//   now(): number                                   ms
//   random(bytes: Uint8Array): void                 fill
//   nodeType(name): NodeTypeInfo | undefined
//   append(run, lines: string, expectSeq): number   the last seq written, or -(actual + 1) on a conflict
//   readLines(run, afterSeq, limit): string         lines joined by "\n"; limit 0: to the end
//   lastSeq(run): number                            0: no journal
//   putIndex(row: string): void                     a RunIndexRow as JSON
//   getIndex(run): string | undefined
//   putBlob(ref, bytes: Uint8Array): void           bytes is a view of the module's memory: copy it to keep it
//   getBlob(ref): Uint8Array | undefined
// One that throws fails the call: the answer is {error: {code: "internal"}} with the thrown value as `error.cause`.

const enc = new TextEncoder();
const dec = new TextDecoder();
const FAILED = 0xffffffffffffffffn;

export function instantiate(module) {
  let io; // the run object whose call is running
  let thrown;
  let core;
  const bytes = (ptr, len) => new Uint8Array(core.memory.buffer, ptr, len);
  const str = (ptr, len) => dec.decode(bytes(ptr, len));
  /** Hand bytes to the module: room from its alloc, which it frees. */
  const give = (data) => {
    if (data === undefined || data === null || data.length === 0) return 0n;
    const b = typeof data === "string" ? enc.encode(data) : data;
    const ptr = core.alloc(b.length);
    bytes(ptr, b.length).set(b);
    return (BigInt(ptr) << 32n) | BigInt(b.length);
  };
  const guard = (failed, f) => (...args) => {
    try {
      return f(...args);
    } catch (e) {
      thrown ??= { e };
      return failed;
    }
  };
  const env = {
    now: guard(NaN, () => io.now()),
    random: guard(undefined, (ptr, len) => io.random(bytes(ptr, len))),
    node_type: guard(FAILED, (ptr, len) => {
      const t = io.nodeType(str(ptr, len));
      return t ? give(JSON.stringify(t)) : 0n;
    }),
    append: guard(NaN, (run, runLen, lines, linesLen, expect) => io.append(str(run, runLen), str(lines, linesLen), expect)),
    read_lines: guard(FAILED, (run, runLen, after, limit) => give(io.readLines(str(run, runLen), after, limit))),
    last_seq: guard(NaN, (run, runLen) => io.lastSeq(str(run, runLen))),
    put_index: guard(1, (row, rowLen) => (io.putIndex(str(row, rowLen)), 0)),
    get_index: guard(FAILED, (run, runLen) => give(io.getIndex(str(run, runLen)))),
    put_blob: guard(1, (ref, refLen, data, dataLen) => (io.putBlob(str(ref, refLen), bytes(data, dataLen)), 0)),
    get_blob: guard(FAILED, (ref, refLen) => give(io.getBlob(str(ref, refLen)))),
  };
  core = new WebAssembly.Instance(module, { env }).exports;
  return {
    exports: core,
    /** One request, one answer (README.md, "The answer"). `forIo`: not needed by new, drop, check, timeouts. */
    call(forIo, request) {
      const b = enc.encode(JSON.stringify(request));
      const ptr = core.alloc(b.length);
      bytes(ptr, b.length).set(b);
      [io, thrown] = [forIo, undefined];
      let packed;
      try {
        packed = core.call(ptr, b.length);
      } finally {
        io = undefined;
      }
      const [out, len] = [Number(packed >> 32n), Number(packed & 0xffffffffn)];
      const answer = JSON.parse(str(out, len));
      core.free(out, len);
      if (thrown && answer.error) answer.error.cause = thrown.e;
      return answer;
    },
  };
}
