import { FLOW_NODE_TYPES, apply, checkGraph, compile, createEngine, indexRowOf, withoutChoices } from "@buffaflow/core";
import type { EngineCore } from "./engine-core.ts";

/** The TypeScript core: `ENGINE = "ts"`, the default build. */
export const tsCore: EngineCore = {
  name: "ts",
  createEngine: (opts) => createEngine(opts),
  checkGraph(graph, types) {
    const byName = new Map([...types, ...FLOW_NODE_TYPES].map((t) => [t.name, t]));
    return checkGraph(graph, (name) => byName.get(name));
  },
  flowNodeTypes: () => FLOW_NODE_TYPES,
  indexRow(_run, page) {
    let st: ReturnType<typeof apply> | undefined;
    for (let seq = 0; ; ) {
      const entries = page(seq);
      if (entries.length === 0) break;
      for (const e of entries) st = apply(st, e);
      seq = entries[entries.length - 1]!.seq;
    }
    return st ? indexRowOf(st) : undefined;
  },
  holds(graph, types) {
    const holds = new Map<string, number>();
    for (const p of compile(graph, types).nodes.values()) holds.set(p.type.name, Math.max(holds.get(p.type.name) ?? 0, p.timeoutMs));
    return holds;
  },
  withoutChoices,
};
