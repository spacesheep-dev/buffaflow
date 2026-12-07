// Node types (the host's catalogue, with each type's ports, timeout and version) and Settings (read-only limits and
// telemetry, as the host runs with them).
import type { NodeKind, NodeTypeInfo, PortSpec, SettingsView } from "@graph-engine/core";
import { useMemo, useState } from "preact/hooks";
import { Page, Pending, SkelRows, Stale, useLoad, type Loaded } from "./library.tsx";
import type { PageProps } from "./workflows.tsx";

const KINDS: NodeKind[] = ["event", "action", "value", "flow"];
const KIND_WORD: Record<NodeKind, string> = { event: "Events", action: "Actions", value: "Values", flow: "Flow" };
const KIND_SAYS: Record<NodeKind, string> = {
  event: "Start a run",
  action: "Do something through the host",
  value: "Give a value, no side effects",
  flow: "Built into the engine",
};

function Ports({ ports }: { ports: PortSpec[] }) {
  if (!ports.length) return <span class="faint">None</span>;
  return (
    <span class="plist">
      {ports.map((p) => (
        <span key={p.name} class={`port${p.execution ? " exec" : ""}`} title={p.execution ? "Execution port" : `Data port${p.type ? `: ${p.type}` : ""}${p.required ? ", required" : ""}`}>
          <span class="pk" />
          {p.name}
          {p.type && <span class="ty">{p.type}</span>}
          {p.required && <span class="req" aria-label="required">*</span>}
        </span>
      ))}
    </span>
  );
}

export function NodeTypesPage(p: PageProps & { types: Loaded<NodeTypeInfo[]> }) {
  const load = p.types;
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<NodeKind | "all">("all");
  const all = load.data ?? [];
  const shown = useMemo(() => {
    const w = q.trim().toLowerCase();
    return all
      .filter((t) => (kind === "all" || t.kind === kind) && (!w || t.name.toLowerCase().includes(w) || [...t.inputs, ...t.outputs].some((x) => x.name.toLowerCase().includes(w))))
      .sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || a.name.localeCompare(b.name));
  }, [all, q, kind]);

  return (
    <Page
      theme={p.theme}
      phone={p.phone}
      crumbs={[{ label: "Node types" }]}
      loads={[load as Loaded<unknown>]}
      tools={
        <label class="search">
          ⌕
          <input value={q} placeholder="Find a type or port" onInput={(e) => setQ((e.target as HTMLInputElement).value)} aria-label="Find a node type" />
        </label>
      }
    >
      <div class="sheet">
        <div class="sheet-head">
          <h1>Node types</h1>
          {load.data && <span class="count">{all.length}</span>}
          <div class="chips">
            {(["all", ...KINDS] as const).map((k) => (
              <button key={k} class={`chip${kind === k ? " on" : ""}`} onClick={() => setKind(k)}>
                {k === "all" ? "All" : KIND_WORD[k]} {load.data && <b>{k === "all" ? all.length : all.filter((t) => t.kind === k).length}</b>}
              </button>
            ))}
          </div>
        </div>
        <Stale load={load} />
        <Pending load={load} what="node types" skeleton={<SkelRows cols={5} />} />
        {load.data &&
          (all.length === 0 ? (
            <div class="state">
              <h3>The host doesn't list its node types</h3>
              <p>Graphs still draw from their wires. A host that answers GET /v1/node-types shows its catalogue here.</p>
            </div>
          ) : shown.length === 0 ? (
            <div class="state">
              <h3>No node types match</h3>
              <p>Nothing has a name or port like “{q}”.</p>
              <button
                class="btn"
                onClick={() => {
                  setQ("");
                  setKind("all");
                }}
              >
                Show all
              </button>
            </div>
          ) : (
            <div class="tbl nt-tbl" role="table" aria-label="Node types">
              <div class="tr th" role="row">
                <span role="columnheader">Type</span>
                <span role="columnheader">Inputs</span>
                <span role="columnheader">Outputs</span>
                <span role="columnheader">Timeout</span>
                <span role="columnheader">Version</span>
              </div>
              {shown.map((t) => (
                <div key={t.name} class="tr" role="row">
                  <span role="cell" class="name">
                    <b class="mono">{t.name}</b>
                    <span class={`kindtag k-${t.kind}`} title={KIND_SAYS[t.kind]}>
                      {t.kind}
                    </span>
                  </span>
                  <span role="cell">
                    <span class="unit">In </span>
                    <Ports ports={t.inputs} />
                  </span>
                  <span role="cell">
                    <span class="unit">Out </span>
                    <Ports ports={t.outputs} />
                  </span>
                  <span role="cell">
                    <span class="unit">Timeout </span>
                    {t.kind !== "action" ? <span class="faint">—</span> : (t.timeout ?? <span class="faint">60s</span>)}
                  </span>
                  <span role="cell" class="mono">
                    <span class="unit">Version </span>
                    {t.version ?? <span class="faint">—</span>}
                  </span>
                </div>
              ))}
            </div>
          ))}
        {load.data && all.length > 0 && (
          <p class="faint foot-note">
            <span class="port exec">
              <span class="pk" />
            </span>{" "}
            execution port · <span class="port"><span class="pk" /></span> data port · * required · a timeout in grey is the engine's default
          </p>
        )}
      </div>
    </Page>
  );
}

export function SettingsPage(p: PageProps) {
  const { client } = p;
  const load = useLoad(client, "settings", async () => (await client.settings()) ?? null, 60_000);
  const s = load.data as SettingsView | null | undefined;
  const limits = s ? Object.entries(s.limits).sort(([a], [b]) => a.localeCompare(b)) : [];

  return (
    <Page theme={p.theme} phone={p.phone} crumbs={[{ label: "Settings" }]} loads={[load as Loaded<unknown>]}>
      <div class="sheet narrow">
        <div class="sheet-head">
          <h1>Settings</h1>
          <span class="subtle">Read-only: from the host's config and environment</span>
        </div>
        <Stale load={load} />
        <Pending load={load} what="settings" skeleton={<SkelRows n={3} cols={3} />} />
        {s === null && (
          <div class="state">
            <h3>This host doesn't share its settings</h3>
            <p>It answers GET /v1/settings with 404. Its limits and telemetry are set where it's deployed.</p>
          </div>
        )}
        {s && (
          <>
            <section class="panel-sec" aria-labelledby="limits-h">
              <h2 id="limits-h">Limits</h2>
              <p class="subtle">Per space, how many steps of a node type run at once, and how many start a minute. A step over a limit waits its turn.</p>
              {limits.length === 0 ? (
                <p class="empty-line">No limits: every node type runs as fast as the host allows.</p>
              ) : (
                <div class="tbl lim-tbl" role="table" aria-label="Limits">
                  <div class="tr th" role="row">
                    <span role="columnheader">Node type</span>
                    <span role="columnheader" class="num">
                      At once
                    </span>
                    <span role="columnheader" class="num">
                      Starts a minute
                    </span>
                  </div>
                  {limits.map(([type, l]) => (
                    <div key={type} class="tr" role="row">
                      <span role="cell" class="mono">
                        {type}
                      </span>
                      <span role="cell" class="num">
                        <span class="unit">At once </span>
                        {l.concurrent ?? <span class="faint">No limit</span>}
                      </span>
                      <span role="cell" class="num">
                        <span class="unit">A minute </span>
                        {l.perMinute ?? <span class="faint">No limit</span>}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>
            <section class="panel-sec" aria-labelledby="tel-h">
              <h2 id="tel-h">Telemetry</h2>
              <p class="subtle">Spans and metrics go over OpenTelemetry (OTLP) when an endpoint is set.</p>
              <dl class="kv wide">
                <dt>Status</dt>
                <dd>
                  {s.telemetry.endpoint ? (
                    <span class="pill s-done">
                      <span class="dot" />
                      Exporting
                    </span>
                  ) : (
                    <span class="pill s-idle">
                      <span class="dot" />
                      Off
                    </span>
                  )}
                </dd>
                <dt>OTLP endpoint</dt>
                <dd class="mono">{s.telemetry.endpoint ?? <span class="faint">Not set</span>}</dd>
                <dt>Service name</dt>
                <dd class="mono">{s.telemetry.service ?? <span class="faint">Not set</span>}</dd>
              </dl>
              <p class="faint">
                Set <span class="mono">OTEL_EXPORTER_OTLP_ENDPOINT</span> and <span class="mono">OTEL_SERVICE_NAME</span> where the engine runs, then restart it. Headers
                and keys are never shown here.
              </p>
            </section>
            <section class="panel-sec" aria-labelledby="eng-h">
              <h2 id="eng-h">Engine</h2>
              <dl class="kv wide">
                <dt>Address</dt>
                <dd class="mono">{client.base}</dd>
              </dl>
            </section>
          </>
        )}
      </div>
    </Page>
  );
}
