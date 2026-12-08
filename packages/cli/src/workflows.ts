// The library's graphs for `buffaflow dev`: one JSON file per workflow in a folder, node types, checks, settings.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { FLOW_NODE_TYPES, type Graph, type LimitConfig, type NodeTypeInfo, type SettingsView } from "@buffaflow/core";

/** A workflow's id, and so its file's name (`<id>.json`). */
export const WORKFLOW_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface StoredWorkflow {
  id: string;
  /** Its display name: the file's top-level "name", beside the graph's keys. Unset: not said. */
  name?: string;
  graph: Graph;
  updatedAt: number;
  /** When it was archived: the file's top-level "archivedAt". Unset: it isn't. */
  archivedAt?: number;
}

/** A folder of `<id>.json` graphs. A missing folder is an empty library; saving makes it. */
export class WorkflowFolder {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** Every workflow id in the folder, sorted. Files whose names aren't ids are left out. */
  ids(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json") && WORKFLOW_ID.test(f.slice(0, -5)))
      .map((f) => f.slice(0, -5))
      .sort();
  }

  /** `<id>.fixtures.json` beside the graph, when there is one: the stand-in answers for that workflow's runs. */
  fixtures(id: string | undefined): string | undefined {
    if (!id || !WORKFLOW_ID.test(id)) return undefined;
    const file = join(this.dir, `${id}.fixtures.json`);
    return existsSync(file) ? file : undefined;
  }

  /** The workflow, or undefined when there's no such file. A file that isn't JSON throws. */
  read(id: string): StoredWorkflow | undefined {
    const file = this.file(id);
    let text: string;
    let updatedAt: number;
    try {
      updatedAt = Math.floor(statSync(file).mtimeMs);
      text = readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (e) {
      throw new Error(`${file} isn't JSON: ${(e as Error).message}`);
    }
    const { graph, name, archivedAt } = splitName(json);
    return { id, ...(name ? { name } : {}), graph, updatedAt, ...(archivedAt ? { archivedAt } : {}) };
  }

  /**
   * Save the graph: written to a temp file beside it, then renamed over it, so a reader never sees half a file. The
   * name goes in the file too; no name (or an empty one) keeps the name the file has. A save keeps an archived
   * workflow archived.
   */
  write(id: string, graph: Graph, name?: string): number {
    let was: StoredWorkflow | undefined;
    try {
      was = this.read(id);
    } catch {
      // the file there isn't JSON: it's replaced, and had no name we can keep
    }
    return this.put(id, graph, name || was?.name, was?.archivedAt);
  }

  /**
   * Archive the workflow (`archived` true, at `now`) or restore it. The file's time stays: archiving isn't an edit.
   * One archived already keeps the time it was first archived. undefined: no such workflow.
   */
  archive(id: string, archived: boolean, now: number = Date.now()): StoredWorkflow | undefined {
    const was = this.read(id);
    if (!was) return undefined;
    const archivedAt = archived ? (was.archivedAt ?? now) : undefined;
    if (archivedAt === was.archivedAt) return was;
    const file = this.file(id);
    this.put(id, was.graph, was.name, archivedAt);
    // to the millisecond updatedAt is read at
    utimesSync(file, new Date(), new Date(was.updatedAt));
    const { archivedAt: _, ...rest } = was;
    return { ...rest, ...(archivedAt ? { archivedAt } : {}) };
  }

  private put(id: string, graph: Graph, name: string | undefined, archivedAt: number | undefined): number {
    const file = this.file(id);
    mkdirSync(this.dir, { recursive: true });
    const temp = join(this.dir, `.${id}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    try {
      writeFileSync(temp, JSON.stringify({ ...(name ? { name } : {}), ...(archivedAt ? { archivedAt } : {}), ...splitName(graph).graph }, null, 2) + "\n");
      renameSync(temp, file);
    } catch (e) {
      try {
        unlinkSync(temp);
      } catch {}
      throw e;
    }
    return Math.floor(statSync(file).mtimeMs);
  }

  private file(id: string): string {
    if (!WORKFLOW_ID.test(id)) throw new Error(`bad workflow id ${JSON.stringify(id)}`);
    return join(this.dir, `${id}.json`);
  }
}

/** A workflow file's JSON as its graph, its name (a top-level string "name") and when it was archived (a top-level number "archivedAt"), apart. */
function splitName(json: unknown): { graph: Graph; name?: string; archivedAt?: number } {
  if (json === null || typeof json !== "object" || Array.isArray(json) || !("name" in json || "archivedAt" in json)) return { graph: json as Graph };
  const { name, archivedAt, ...graph } = json as Record<string, unknown>;
  return {
    graph: graph as unknown as Graph,
    ...(typeof name === "string" && name ? { name } : {}),
    ...(typeof archivedAt === "number" && archivedAt > 0 ? { archivedAt } : {}),
  };
}

/** Node types for the palette: the core's flow types, then each named type the host knows, sorted by name. */
export function listNodeTypes(names: Iterable<string>, nodeType: (name: string) => NodeTypeInfo | undefined): NodeTypeInfo[] {
  const out = new Map<string, NodeTypeInfo>();
  for (const info of FLOW_NODE_TYPES) out.set(info.name, info);
  for (const name of names) {
    if (out.has(name) || name.startsWith("flow.")) continue;
    const info = nodeType(name);
    if (info) out.set(name, info);
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** What the settings page shows: the engine's limits and where traces go. Never a header, a key or a password. */
export function settingsView(limits: LimitConfig, env: NodeJS.ProcessEnv = process.env): SettingsView {
  const telemetry: SettingsView["telemetry"] = {};
  const endpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (endpoint) telemetry.endpoint = withoutSecrets(endpoint);
  if (env.OTEL_SERVICE_NAME) telemetry.service = env.OTEL_SERVICE_NAME;
  return { limits, telemetry };
}

/** An endpoint without its `user:pass@`, query or fragment (where tokens go). Plain text, so a value that isn't a URL is cleaned too. */
export function withoutSecrets(endpoint: string): string {
  return endpoint.replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^/?#]*@/i, "$1").replace(/[?#].*$/, "");
}
