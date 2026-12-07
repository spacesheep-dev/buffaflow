// `graph-engine new <name>`: a small graph that shows each part (a wait for a person, a router, a retry),
// with fixtures that answer for every node and an input.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { Graph } from "@graph-engine/core";
import type { Fixtures } from "./host.ts";
import type { Io } from "./main.ts";
import { need, UsageError, type Parsed } from "./util.ts";

export function scaffold(name: string): { graph: Graph; fixtures: Fixtures; input: { name: string } } {
  const graph: Graph = {
    version: "1",
    nodes: [
      { id: "start", type: "demo.start", label: "Someone asks for a greeting" },
      { id: "greet", type: "demo.greet", values: { text: "Hello, {{ name }}!" } },
      { id: "approve", type: "demo.ask_person", label: "A person approves it" },
      { id: "route", type: "flow.router", values: { routes: [{ port: "yes", when: { equals: true } }] } },
      { id: "send", type: "demo.notify", retry: { maxAttempts: 3, initialInterval: "1s" }, timeout: "10s" },
    ],
    wires: [
      { from: { node: "start", port: "then" }, to: { node: "greet", port: "run" } },
      { from: { node: "start", port: "name" }, to: { node: "greet", port: "name" } },
      { from: { node: "greet", port: "then" }, to: { node: "approve", port: "run" } },
      { from: { node: "greet", port: "greeting" }, to: { node: "approve", port: "question" } },
      { from: { node: "approve", port: "then" }, to: { node: "route", port: "run" } },
      { from: { node: "approve", port: "ok" }, to: { node: "route", port: "value" } },
      { from: { node: "route", port: "yes" }, to: { node: "send", port: "run" } },
      { from: { node: "greet", port: "greeting" }, to: { node: "send", port: "text" } },
    ],
  };
  const fixtures: Fixtures = {
    workflow: name,
    steps: {
      greet: { done: { outputs: { greeting: "{{input.text}}" } }, delay: "300ms" },
      approve: { wait: { on: "answer", timeout: "1d" } },
      send: [
        { failed: { message: "rate limited", retryable: true }, delay: "200ms" },
        { done: { outputs: { sent: true, text: "{{input.text}}" } }, delay: "200ms" },
      ],
    },
  };
  return { graph, fixtures, input: { name: "Ada" } };
}

export async function cmdNew(args: Parsed, io: Io): Promise<number> {
  const dir = resolve(need(args, 0, "a name: graph-engine new <name>"));
  const name = basename(dir);
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(name)) throw new UsageError(`"${name}": use lower case letters, digits, - and _`);
  if (existsSync(dir) && readdirSync(dir).length > 0) throw new UsageError(`${dir} exists and isn't empty`);
  mkdirSync(dir, { recursive: true });
  const { graph, fixtures, input } = scaffold(name);
  const write = (file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value, null, 2) + "\n");
  write("graph.json", graph);
  write("fixtures.json", fixtures);
  write("input.json", input);
  const rel = need(args, 0, "");
  io.out(`made ${rel}/: graph.json (5 nodes), fixtures.json (canned answers), input.json`);
  io.out(`run it:  graph-engine run ${rel}/graph.json --input ${rel}/input.json`);
  return 0;
}
