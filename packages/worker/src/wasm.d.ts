// A .wasm import is a compiled module (wrangler's CompiledWasm rule): instantiated once per isolate.
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
