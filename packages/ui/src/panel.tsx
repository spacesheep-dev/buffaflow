// The step panel under the timeline: the selected step, its input and its output (GetPayload), its attempts.
import type { JournalEntry, Json, RunView, StepView } from "@buffaflow/core";
import { useEffect, useState } from "preact/hooks";
import { ApiError, OfflineError, type Client } from "./api.ts";
import { fmtClockS, fmtDur, itemRanges, stepTitle, type Seg } from "./model.ts";

interface Props {
  client: Client;
  view: RunView;
  events: JournalEntry[];
  step: StepView | undefined;
  segs: Seg[];
  /** The other For-each items on the selected row, when it packs several: numbered from 1. */
  items?: number[];
}

/** What a step waits on, in words: "an answer", as Waiting on you says it. */
const WAITS_ON = { answer: "an answer", event: "an event", job: "a job", time: "a timer" } as const;

export function Panel({ client, view, events, step, segs, items }: Props) {
  if (!step) {
    return (
      <div class="drawer">
        <div>
          <div class="section-label">Selected step</div>
          <p class="subtle" style={{ margin: 0 }}>
            This run hasn't started a step yet.
          </p>
        </div>
        <div />
        <div />
      </div>
    );
  }
  const node = view.graph.nodes.find((n) => n.id === step.node);
  const started = events.find((e) => e.seq === step.firstSeq);
  // the idempotency key as the engine wrote it: a reset step's key ends in #n
  const lastStart = [...events].reverse().find((e) => e.type === "step_started" && e.step === step.step);
  const key = lastStart && "key" in lastStart ? lastStart.key : `${view.index.run}/${step.step}`;
  const doneEntry = [...events].reverse().find((e) => e.type === "step_done" && e.step === step.step);
  const attempts = segs.filter((g) => g.kind !== "gap" && g.kind !== "wait" && !g.old);
  const actor = (events[0] as { actor?: { name?: string } } | undefined)?.actor?.name;
  const failedTries = attempts.filter((g) => g.kind === "fail");
  const sameMsg = failedTries.length > 1 && failedTries.every((g) => g.message === failedTries[0]!.message);

  return (
    <div class="drawer">
      <section tabIndex={0} aria-label="Selected step">
        <div class="section-label">Selected step</div>
        <h2>{stepTitle(view, step)}</h2>
        {(step.status === "failed" || step.status === "timed_out") && (
          <div class="errbox">
            <b>
              {step.error ?? "Failed"}
              {sameMsg ? `, ${failedTries.length} tries` : ""}
            </b>
            <span class="mono">
              {node?.type ?? step.node}
              {node?.retry ? ` · retry ${node.retry.maxAttempts}, backoff ${node.retry.initialInterval ?? "1s"}` : " · no retries"}
            </span>
          </div>
        )}
        {step.status === "waiting" && step.waitingOn && (
          <div class="errbox" style={{ borderColor: "var(--warn-border)", background: "var(--warn-tint)", color: "var(--warn-text)" }}>
            <b>
              Waits on {WAITS_ON[step.waitingOn.on]}
              {step.waitingOn.match && step.waitingOn.match.name !== step.waitingOn.on ? ` “${step.waitingOn.match.name}”` : ""}
              {step.waitingOn.job ? ` ${step.waitingOn.job}` : ""}
            </b>
            <span class="mono">{step.deadline ? `until ${new Date(step.deadline).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}` : "no deadline"}</span>
          </div>
        )}
        <dl class="kv">
          <dt>Node</dt>
          <dd>
            <span class="mono">{step.node}</span> <span class="faint">{node?.type}</span>
          </dd>
          {items && items.length > 1 && (
            <>
              <dt>Row</dt>
              <dd>
                Items {itemRanges(items)}, one after another
              </dd>
            </>
          )}
          <dt>Step key</dt>
          <dd class="mono" title={key}>
            {key.replace(view.index.run, view.index.run.slice(-6).toLowerCase())}
          </dd>
          {step.startedAt && (
            <>
              <dt>Started</dt>
              <dd>{fmtClockS(step.startedAt)}</dd>
            </>
          )}
          {step.endedAt && step.startedAt && (
            <>
              <dt>Took</dt>
              <dd>{fmtDur(step.endedAt - step.startedAt)}</dd>
            </>
          )}
          {actor && (
            <>
              <dt>Acts as</dt>
              <dd>{actor}</dd>
            </>
          )}
        </dl>
        {attempts.length > 0 && (
          <div>
            <div class="section-label" style={{ marginBottom: "2px" }}>
              Tries
            </div>
            {attempts.map((g, i) => (
              <div class="attempt" key={i}>
                <span class={`dot ${g.kind === "fail" ? "s-failed" : g.kind === "done" ? "s-done" : g.kind === "run" ? "s-running" : "s-idle"}`} />
                <span>
                  Try {g.attempt ?? i + 1} <span class="when">· {fmtClockS(g.from)} · {fmtDur(g.to - g.from)}</span>
                </span>
                <span class="subtle">{g.kind === "fail" ? (g.message ?? "failed") : g.kind === "done" ? "done" : g.kind === "run" ? "running" : "stopped"}</span>
              </div>
            ))}
          </div>
        )}
      </section>
      <div>
        <div class="section-label">Input</div>
        {started ? <Payload client={client} run={view.index.run} seq={started.seq} /> : <pre class="code note">Not run yet: no input.</pre>}
      </div>
      <div>
        <div class="section-label">Output</div>
        {doneEntry && step.status === "done" ? (
          <Payload client={client} run={view.index.run} seq={doneEntry.seq} />
        ) : (
          <pre class="code note">{noOutput(step, failedTries.length)}</pre>
        )}
      </div>
    </div>
  );
}

function noOutput(step: StepView, fails: number): string {
  switch (step.status) {
    case "failed":
    case "timed_out":
      return fails > 1 ? `No output: every try failed (${fails}).` : "No output: it failed.";
    case "waiting":
      return `No output yet: it waits on ${step.waitingOn ? WAITS_ON[step.waitingOn.on] : "a signal"}.`;
    case "running":
      return "No output yet: it's running.";
    case "cancelled":
      return "No output: the run was cancelled.";
    default:
      return "Not run yet.";
  }
}

/** One GetPayload, shown as JSON: the cached copy at once, then the fresh one. */
function Payload({ client, run, seq }: { client: Client; run: string; seq: number }) {
  const key = `payload:${run}:${seq}`;
  const [state, setState] = useState<{ data?: Json; loading: boolean; error?: Error }>(() => ({ data: client.cached<Json>(key)?.data, loading: true }));
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ data: client.cached<Json>(key)?.data, loading: true });
    client.getPayload(run, seq).then(
      (data) => live && setState({ data, loading: false }),
      (error: Error) => live && setState((s) => ({ ...s, loading: false, error })),
    );
    return () => {
      live = false;
    };
  }, [key, tick]);

  if (state.data !== undefined) return <JsonView value={state.data} />;
  if (state.loading) return <div class="code"><div class="skel" style={{ width: "60%", marginBottom: "8px" }} /><div class="skel" style={{ width: "80%", marginBottom: "8px" }} /><div class="skel" style={{ width: "40%" }} /></div>;
  const e = state.error;
  return (
    <div class="errbox">
      <b>{e instanceof OfflineError ? "Offline: can't load this payload" : "Couldn't load this payload"}</b>
      <span class="mono">
        {e instanceof ApiError ? `${e.where} → ${e.status} ${e.code}: ${e.message}` : e instanceof OfflineError ? e.where : String(e)}
      </span>
      <div>
        <button class="btn" onClick={() => setTick((t) => t + 1)}>
          Retry
        </button>
      </div>
    </div>
  );
}

/** JSON with keys, strings and numbers coloured as in design B. */
export function JsonView({ value }: { value: Json }) {
  const text = JSON.stringify(value, null, 2) ?? "null";
  const parts: preact.JSX.Element[] = [];
  const re = /("(?:[^"\\]|\\.)*")(\s*:)?|\b(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null)\b/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(<>{text.slice(last, m.index)}</>);
    if (m[1]) {
      const str = m[1].length > 400 ? m[1].slice(0, 400) + "…\"" : m[1];
      parts.push(<span key={i++} class={m[2] ? "k" : "s"}>{str}</span>);
      if (m[2]) parts.push(<>{m[2]}</>);
    } else parts.push(<span key={i++} class="n">{m[3]}</span>);
    last = re.lastIndex;
  }
  parts.push(<>{text.slice(last)}</>);
  return <pre class="code">{parts}</pre>;
}
