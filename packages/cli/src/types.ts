// Node types read off a graph, so stand-in hosts need no registry: a type's ports are the ones its nodes use.
import type { Graph, GraphNode, NodeKind, NodeTypeInfo, PortSpec } from "@graph-engine/core";

/** Execution outputs every action has, and the one a wait adds. */
const EXEC_OUTPUTS = new Set(["then", "failed", "timeout"]);
/** The execution input's name. */
export const EXEC_INPUT = "run";

const isFlow = (type: string) => type.startsWith("flow.");

/**
 * One NodeTypeInfo per host (non-flow) type in the graph.
 * A wire is an execution wire when its source port is an execution output, or it goes into an execution input.
 * Kind: an action has an execution input; an event only execution outputs; a value no execution ports at all.
 * `answerPorts` names more execution outputs for a node: the ports its canned answers take.
 */
export function inferNodeTypes(graph: Graph, answerPorts: (node: GraphNode) => string[] = () => []): NodeTypeInfo[] {
  const typeOf = new Map(graph.nodes.map((n) => [n.id, n.type]));
  const byType = new Map<string, { inputs: Map<string, PortSpec>; outputs: Map<string, PortSpec> }>();
  const entry = (type: string) => {
    let e = byType.get(type);
    if (!e) byType.set(type, (e = { inputs: new Map(), outputs: new Map() }));
    return e;
  };
  for (const node of graph.nodes) {
    if (isFlow(node.type)) continue;
    const e = entry(node.type);
    for (const name of Object.keys(node.values ?? {})) {
      if (!e.inputs.has(name)) e.inputs.set(name, { name });
    }
  }
  const extra = new Map<string, Set<string>>();
  for (const node of graph.nodes) {
    const ports = answerPorts(node);
    if (ports.length) extra.set(node.id, new Set(ports));
  }
  for (const wire of graph.wires) {
    const execution =
      EXEC_OUTPUTS.has(wire.from.port) || wire.to.port === EXEC_INPUT || !!wire.side || !!extra.get(wire.from.node)?.has(wire.from.port);
    const fromType = typeOf.get(wire.from.node);
    const toType = typeOf.get(wire.to.node);
    if (fromType && !isFlow(fromType)) {
      entry(fromType).outputs.set(wire.from.port, execution ? { name: wire.from.port, execution } : { name: wire.from.port });
    }
    if (toType && !isFlow(toType)) {
      entry(toType).inputs.set(wire.to.port, execution ? { name: wire.to.port, execution } : { name: wire.to.port });
    }
  }
  return [...byType].map(([name, e]) => {
    const inputs = [...e.inputs.values()];
    const outputs = [...e.outputs.values()];
    const execIn = inputs.some((p) => p.execution);
    const execOut = outputs.some((p) => p.execution);
    const kind: NodeKind = execIn ? "action" : execOut ? "event" : "value";
    if (kind === "action") {
      for (const port of ["then", "failed", ...[...extra].filter(([id]) => typeOf.get(id) === name).flatMap(([, p]) => [...p])]) {
        if (!e.outputs.has(port)) outputs.push({ name: port, execution: true });
      }
    }
    return { name, kind, inputs, outputs };
  });
}
