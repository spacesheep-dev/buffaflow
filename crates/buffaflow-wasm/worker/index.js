// Loads the wasm core when the isolate starts (that is the cold start) and runs one fixture per request.
import wasm from "../../target/wasm32-unknown-unknown/wasm/buffaflow_wasm.wasm";
import graph from "../../../testdata/graphs/parallel_join.json";
import host from "../../../testdata/graphs/parallel_join.host.json";

const core = new WebAssembly.Instance(wasm, {}).exports;
const text = { enc: new TextEncoder(), dec: new TextDecoder() };

/** JSON in, JSON out: the job is written into the module's memory and the answer is read back out of it. */
function job(input) {
  const bytes = text.enc.encode(JSON.stringify(input));
  const at = core.alloc(bytes.length);
  new Uint8Array(core.memory.buffer, at, bytes.length).set(bytes);
  const answer = core.job(at, bytes.length);
  const [ptr, len] = [Number(answer >> 32n), Number(answer & 0xffffffffn)];
  const out = JSON.parse(text.dec.decode(new Uint8Array(core.memory.buffer, ptr, len)));
  core.free(ptr, len);
  return out;
}

export default {
  fetch() {
    const { journal, error } = job({ kind: "fixture", name: "parallel_join", graph, host });
    return Response.json({ entries: journal?.trimEnd().split("\n").length - 1, error });
  },
};
