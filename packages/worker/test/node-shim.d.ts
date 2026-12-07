// The conformance suite's helpers name this type for stores that span processes. The Worker has no processes.
declare module "node:child_process" {
  export type ChildProcess = any;
}
