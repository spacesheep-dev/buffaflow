// Node types (the host's catalogue, with each type's ports, timeout and version) and Settings (read-only limits and
// telemetry, as the host runs with them).
import type { NodeKind, NodeTypeInfo, PortSpec, SettingsView } from "@buffaflow/core";
import { useMemo, useState } from "preact/hooks";
import { EffectMark } from "./graph/effect.tsx";
import { Page, Pending, SkelRows, Stale, useLoad, type Loaded } from "./library.tsx";
import type { PageProps } from "./workflows.tsx";
import { ScreenTitle } from "./hosted.tsx";

const KINDS: NodeKind[] = ["event", "action", "value", "flow"];
const KIND_WORD: Record<NodeKind, string> = { event: "Events", action: "Actions", value: "Values", flow: "Flow" };
const KIND_ONE: Record<NodeKind, string> = { event: "event", action: "action", value: "value", flow: "flow" };
const KIND_SAYS: Record<NodeKind, string> = {
  event: "Start a run",
  action: "Do something through the host",
  value: "Give a value, no side effects",
  flow: "Built into the engine",
};

/**
 * The page's sections: each group a type says it belongs to (NodeTypeInfo.group), in the order the host lists its
 * types (the host decides, as in the editor's list), then the kinds, for the types with no group. A section's key is "g:<group>" or the kind.
 */
type Section = { key: string; label: string; says?: string; has: (t: NodeTypeInfo) => boolean };
function sectionsOf(all: NodeTypeInfo[]): Section[] {
  const groups = [...new Set(all.flatMap((t) => (t.group ? [t.group] : [])))];
  return [
    ...groups.map((g): Section => ({ key: `g:${g}`, label: g, says: `Node types for ${g}`, has: (t) => t.group === g })),
    ...KINDS.map((k): Section => ({ key: k, label: KIND_WORD[k], says: KIND_SAYS[k], has: (t) => !t.group && t.kind === k })),
  ].filter((x) => all.some(x.has));
}

/** "Changes things", "Reads only" or "–", with the mark the canvas puts on a type that changes things. */
function Effect({ t }: { t: NodeTypeInfo }) {
  if (t.effect === "changes") return <EffectMark t={t} words="Changes things" />;
  if (t.effect === "reads") return <span class="ty-reads">Reads only</span>;
  return <>–</>;
}

/** A port as the design writes it: a triangle for an execution port, a dot for a data port. */
function Ports({ ports }: { ports: PortSpec[] }) {
  if (!ports.length) return <span class="ty-none">none</span>;
  return (
    <span class="ty-ps">
      {ports.map((p) => (
        <span key={p.name} class="ty-p" title={p.execution ? "Execution port" : `Data port${p.type ? `: ${p.type}` : ""}${p.required ? ", required" : ""}`}>
          <span class={p.execution ? "fp-ge" : "fp-gd"} aria-hidden="true" />
          {p.name}
          {p.type && <span class="ty-t">{p.type}</span>}
          {p.required && (
            <span class="ty-req" aria-label="required">
              *
            </span>
          )}
        </span>
      ))}
    </span>
  );
}

/** The first three workflows, then "+N more" that opens the rest in place. */
function UsedIn({ names }: { names: string[] }) {
  const [all, setAll] = useState(false);
  if (names.length <= 3 || all) return <span>{names.join(", ")}</span>;
  return (
    <span>
      {names.slice(0, 3).join(", ")}{" "}
      <button type="button" class="ty-more" onClick={() => setAll(true)} aria-label={`Show ${names.length - 3} more workflows`}>
        +{names.length - 3} more
      </button>
    </span>
  );
}

/** "60 s" for an action's attempt timeout; what a step may wait on, with its default timeout. */
function waitsWord(t: NodeTypeInfo): string {
  const parts: string[] = [];
  if (t.kind === "action") parts.push(t.timeout ?? "60s");
  for (const w of t.mayWait ?? []) parts.push(`waits on ${w.on === "answer" ? "an answer" : w.on === "event" ? "an event" : w.on === "job" ? "a job" : "a time"}${w.timeout ? ` · ${w.timeout}` : ""}`);
  return parts.join(", ").replace(/(\d+)(ms|s|m|h|d)\b/g, "$1 $2");
}

/** Which workflows use each type: one read of the list, then each workflow's graph (at most 50). */
function useUsedIn(client: PageProps["client"]): Loaded<Record<string, string[]>> {
  return useLoad(
    client,
    "types-used-in",
    async () => {
      const list = await client.listWorkflows();
      const got = await Promise.all(list.slice(0, 50).map((w) => client.getWorkflow(w.id).then((d) => ({ w, d }), () => undefined)));
      const used: Record<string, string[]> = {};
      for (const x of got) {
        if (!x) continue;
        for (const type of new Set(x.d.graph.nodes.map((n) => n.type))) (used[type] ??= []).push(x.w.name ?? x.w.id);
      }
      return used;
    },
    120_000,
  );
}

export function NodeTypesPage(p: PageProps & { types: Loaded<NodeTypeInfo[]> }) {
  const load = p.types;
  const used = useUsedIn(p.client).data;
  const [pick, setPick] = useState<string>("all");
  const all = load.data ?? [];
  const kinds = KINDS.filter((k) => all.some((t) => t.kind === k));
  const sections = useMemo(() => sectionsOf(all), [all]);
  const on = sections.find((x) => x.key === pick);
  const shown = useMemo(
    () => (on ? [on] : sections).map((x) => ({ ...x, types: all.filter(x.has).sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || a.name.localeCompare(b.name)) })),
    [all, sections, on],
  );
  const changes = all.some((t) => t.effect === "changes");
  const count = (k: NodeKind) => all.filter((t) => t.kind === k).length;
  const meta = kinds.map((k) => `${count(k)} ${count(k) === 1 || k === "flow" ? KIND_ONE[k] : KIND_WORD[k].toLowerCase()}`).join(", ");

  return (
    <Page theme={p.theme} phone={p.phone} crumbs={[{ label: "Node types" }]} loads={[load as Loaded<unknown>]}>
      <div class="ap-head">
        <ScreenTitle section>Node types</ScreenTitle>
        {load.data && all.length > 0 && (
          <p class="k-meta">
            {all.length} {all.length === 1 ? "type" : "types"}: {meta} · served by the host
          </p>
        )}
      </div>
      <Stale load={load} />
      <Pending load={load} what="node types" skeleton={<SkelRows cols={5} />} />
      {load.data &&
        (all.length === 0 ? (
          <div class="k-empty">
            <h2>The host doesn't list its node types</h2>
            <p>Graphs still draw from their wires. A host that answers ListNodeTypes shows its catalogue here.</p>
          </div>
        ) : (
          <>
            <div class="ap-tools">
              <ul class="k-chips" aria-label="Show">
                <li>
                  <button type="button" class="k-chip" aria-pressed={!on} onClick={() => setPick("all")}>
                    All
                    <span class="ap-n">{all.length}</span>
                  </button>
                </li>
                {sections.map((x) => (
                  <li key={x.key}>
                    <button type="button" class="k-chip" aria-pressed={on?.key === x.key} onClick={() => setPick(x.key)} title={x.says}>
                      {x.label}
                      <span class="ap-n">{all.filter(x.has).length}</span>
                    </button>
                  </li>
                ))}
              </ul>
              <p class="ty-key">
                <span>
                  <span class="fp-ge" aria-hidden="true" />
                  execution port
                </span>
                <span>
                  <span class="fp-gd" aria-hidden="true" />
                  data port
                </span>
                <span>* required</span>
                {changes && <EffectMark t={{ effect: "changes" }} words="changes things outside the run" />}
              </p>
            </div>
            <div class="ink ty-list">
              <table class="k-table ap-table">
                <thead>
                  <tr>
                    <th>Type</th>
                    <th>Kind</th>
                    <th>Inputs</th>
                    <th>Outputs</th>
                    <th>Waits or times out</th>
                    <th>When it runs</th>
                    <th>Used in</th>
                  </tr>
                </thead>
                {shown.map((x) => (
                  <tbody key={x.key}>
                    {shown.length > 1 && (
                      <tr class="ty-sec">
                        <th colSpan={7} scope="colgroup">
                          {x.label}
                        </th>
                      </tr>
                    )}
                    {x.types.map((t) => {
                      const waits = waitsWord(t);
                      const uses = used?.[t.name];
                      return (
                        <tr key={t.name}>
                          <td>
                            {t.title && <span class="ty-tt">{t.title}</span>}
                            <span class={t.title ? "mono ty-n" : "mono"}>{t.name}</span>
                            {t.version && <span class="ty-v mono"> v{t.version}</span>}
                          </td>
                          <td data-label="Kind">{t.kind}</td>
                          <td data-label="Inputs" class={t.inputs.length ? undefined : "ty-empty"}>
                            <Ports ports={t.inputs} />
                          </td>
                          <td data-label="Outputs" class={t.outputs.length ? undefined : "ty-empty"}>
                            <Ports ports={t.outputs} />
                          </td>
                          <td data-label="Waits or times out" class={waits ? undefined : "ty-empty"}>
                            {waits || "–"}
                          </td>
                          <td data-label="When it runs" class={t.effect ? undefined : "ty-empty"}>
                            <Effect t={t} />
                          </td>
                          <td data-label="Used in" class={uses?.length ? undefined : "ty-empty"}>
                            {uses?.length ? <UsedIn names={uses} /> : used ? <span class="ty-none">none</span> : "–"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                ))}
              </table>
            </div>
          </>
        ))}
    </Page>
  );
}

/** "300" or "No limit"; a "*" row is every node type. */
const limitWord = (n?: number) => (n === undefined ? "No limit" : n.toLocaleString("en"));

export function SettingsPage(p: PageProps) {
  const { client } = p;
  const load = useLoad(client, "settings", async () => (await client.settings()) ?? null, 60_000);
  const types = useLoad(client, "node-types", () => client.nodeTypes(), 120_000);
  const s = load.data as SettingsView | null | undefined;
  const limits = s ? Object.entries(s.limits).sort(([a], [b]) => (a === "*" ? -1 : b === "*" ? 1 : a.localeCompare(b))) : [];
  const reachable = load.data !== undefined && !load.error && !load.offline;

  return (
    <Page theme={p.theme} phone={p.phone} crumbs={[{ label: "Settings" }]} loads={[load as Loaded<unknown>]}>
      <div class="ap-head">
        <ScreenTitle section>Settings</ScreenTitle>
        {reachable && <span class="pill pill-done">Engine reachable</span>}
        {load.offline && <span class="pill pill-wait">Engine not reachable</span>}
        <p class="k-meta">Read only here: the engine's config and environment set them</p>
      </div>
      <Stale load={load} />
      <Pending load={load} what="settings" skeleton={<SkelRows n={3} cols={3} />} />
      {s === null && (
        <div class="k-empty">
          <h2>This host doesn't share its settings</h2>
          <p>Its limits and telemetry are set where it's deployed.</p>
        </div>
      )}
      {s && (
        <>
          <section class="ink se-limits se-sec" aria-labelledby="se-limits">
            <h2 id="se-limits">Limits</h2>
            {limits.length === 0 ? (
              <p class="ap-note">No limits: every node type runs as fast as the host allows.</p>
            ) : (
              <table class="k-table ap-table">
                <thead>
                  <tr>
                    <th>Node type</th>
                    <th class="num">Steps at once</th>
                    <th class="num">Starts a minute</th>
                  </tr>
                </thead>
                <tbody>
                  {limits.map(([type, l]) => (
                    <tr key={type}>
                      <td>{type === "*" ? "Any type" : <span class="mono">{type}</span>}</td>
                      <td data-label="Steps at once" class="num">
                        {limitWord(l.concurrent)}
                      </td>
                      <td data-label="Starts a minute" class="num">
                        {limitWord(l.perMinute)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p class="ap-note">Per space. A step over a limit waits its turn.</p>
          </section>
          <div class="se-quiet">
            <section class="se-sec" aria-labelledby="se-host">
              <h2 id="se-host">Host</h2>
              <dl>
                <div class="se-row">
                  <dt>Engine at</dt>
                  <dd class="mono">{client.base}</dd>
                </div>
                <div class="se-row">
                  <dt>Node types</dt>
                  <dd>
                    {types.data ? (
                      <a class="ap-link se-link" href="#/node-types">
                        {types.data.length}
                      </a>
                    ) : (
                      "–"
                    )}
                  </dd>
                </div>
              </dl>
            </section>
            <section class="se-sec" aria-labelledby="se-traces">
              <h2 id="se-traces">Traces</h2>
              <dl>
                <div class="se-row">
                  <dt>Status</dt>
                  <dd>{s.telemetry.endpoint ? <span class="pill pill-done">Sending</span> : <span class="pill pill-notrun">Off</span>}</dd>
                </div>
                <div class="se-row">
                  <dt>Sent to</dt>
                  <dd class="mono">{s.telemetry.endpoint ?? "Not set"}</dd>
                </div>
                <div class="se-row">
                  <dt>Service name</dt>
                  <dd class="mono">{s.telemetry.service ?? "Not set"}</dd>
                </div>
              </dl>
              <p class="ap-note">
                Set <span class="mono">OTEL_EXPORTER_OTLP_ENDPOINT</span> and <span class="mono">OTEL_SERVICE_NAME</span> where the engine runs. Headers and keys are
                never shown here.
              </p>
            </section>
          </div>
        </>
      )}
    </Page>
  );
}
