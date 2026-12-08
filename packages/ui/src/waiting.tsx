// Waiting on you: every waiting step across runs, soonest deadline first. Answer an ask in place (its choices, a text
// box, or JSON when its answer is an object), send an event or a job's result as JSON, and see when each timer wakes
// or times out.
import type { GraphNode, Json, NodeTypeInfo, RunView, StepView } from "@buffaflow/core";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { errorText, WAITING_PAGE, waitKind, type Client, type WaitingList, type WaitKind } from "./api.ts";
import { Page, Pending, SkelRows, Stale, useLoad, useNow, type Loaded } from "./library.tsx";
import { fmtClock, fmtDur, isAsking, prettySummary, shortRun, stepTitle, workflowLabel, type WorkflowNames } from "./model.ts";
import type { PageProps } from "./workflows.tsx";
import { ScreenTitle } from "./hosted.tsx";

export interface Waiting {
  view: RunView;
  step: StepView;
  node?: GraphNode;
}

export interface Choice {
  label: string;
  payload: Json;
}

const KIND: Record<string, string> = { answer: "Ask", event: "Event", job: "Job", time: "Timer" };
/** The chips' words, in the design's voice. */
/** A card's pill, by what it waits on: the real card and the one drawn while its view is on the way share it. */
const pillClass = (on: string) => (on === "answer" ? "pill pill-wait" : on === "time" ? "pill pill-run" : "pill pill-part");
const pillText = (on: string) => (on === "answer" ? "Waiting on you" : on === "time" ? "Sleeping" : `Waiting on ${on === "job" ? "a job" : "an event"}`);
/** "Asked 09:12 · waiting 6h": since when a step has waited, and for how long. */
function sinceText(on: string, since: number | undefined, now: number): string {
  const at = since === undefined ? undefined : now - since < 20 * 3600e3 ? fmtClock(since) : new Date(since).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  return `${at ? `${on === "answer" ? "Asked" : "Since"} ${at} · ` : ""}waiting ${fmtDur(now - (since ?? now))}`;
}
/** What a deadline `left` ms away reads as (undefined: there is none). */
const outText = (left: number | undefined) => (left === undefined ? "No deadline" : left <= 0 ? "Timed out: wakes on its next check" : `Times out in ${fmtDur(left)}`);
/**
 * The times line of a card still loading, from its run's row: when it began to wait and, once the row has one, its
 * deadline. Never "No deadline": that waits for the view, so the line only ever gains its deadline, never changes it.
 */
export function fillingTimes(on: string, r: { summary?: string; updatedAt?: number; deadline?: number }, now: number): string {
  if (on === "time") return r.summary ? prettySummary(r.summary) : "Waiting";
  return `${sinceText(on, r.updatedAt, now)}${r.deadline === undefined ? "" : ` · ${outText(r.deadline - now)}`}`;
}
const KINDS: Record<string, string> = { answer: "Questions", event: "Events", job: "Jobs", time: "Sleeping" };

/** Every waiting step: asks first (they need a person), then events and jobs, timers last; soonest deadline first in each. */
export function waitingSteps(views: RunView[]): Waiting[] {
  const out: Waiting[] = [];
  for (const view of views) {
    for (const step of view.steps) {
      if (step.status !== "waiting") continue;
      out.push({ view, step, node: view.graph.nodes.find((n) => n.id === step.node) });
    }
  }
  const rank = (w: Waiting) => ["answer", "event", "job", "time"].indexOf(w.step.waitingOn?.on ?? "event");
  return out.sort((a, b) => rank(a) - rank(b) || (a.step.deadline ?? Infinity) - (b.step.deadline ?? Infinity) || (a.step.startedAt ?? 0) - (b.step.startedAt ?? 0));
}

/**
 * What a person can answer an ask with. An unknown outcome: retry, skip or fail (the engine acts on it, as
 * {decision}). An approval (isApproval): Yes or No, as {answer}. Else the node's `choices` value (strings, or {label, value}), each sent as {choice}, which the host
 * turns into the port to follow. No choices: the type's execution outputs past then/failed/timeout stand in as the
 * choices. None of those: the JSON form.
 */
export function choicesFor(w: Waiting, types: NodeTypeInfo[]): Choice[] {
  const where = (w.step.waitingOn?.match?.where ?? {}) as Record<string, Json>;
  if (isAsking(w.step)) return (["retry", "skip", "fail"] as const).map((d) => ({ label: d[0]!.toUpperCase() + d.slice(1), payload: { ...where, decision: d } }));
  if (w.step.waitingOn?.on !== "answer") return [];
  if (isApproval(w, types)) return [{ label: "Yes", payload: { ...where, answer: "yes" } }, { label: "No", payload: { ...where, answer: "no" } }];
  const given = w.node?.values?.choices;
  const cap = (x: string) => x[0]!.toUpperCase() + x.slice(1);
  if (Array.isArray(given)) {
    return given.flatMap((c): Choice[] => {
      if (typeof c === "string") return [{ label: cap(c), payload: { ...where, choice: c } }];
      if (c && typeof c === "object" && !Array.isArray(c) && typeof c.label === "string") return [{ label: c.label, payload: { ...where, choice: (c.value ?? c.label) as Json } }];
      return [];
    });
  }
  const type = types.find((t) => t.name === w.node?.type);
  return (type?.outputs ?? [])
    .filter((o) => o.execution && !["then", "failed", "timeout"].includes(o.name))
    .map((o) => ({ label: cap(o.name), payload: { ...where, choice: o.name } }));
}

/**
 * A step held for a yes before it changes something outside the run (Spacesheep's approval mode): it waits on an
 * answer, and its type says it changes things (`effect: "changes"`) and isn't itself an ask (no `answer` output).
 * Answered {answer: "yes"} or {answer: "no"}.
 */
export function isApproval(w: Waiting, types: NodeTypeInfo[]): boolean {
  if (w.step.waitingOn?.on !== "answer" || isAsking(w.step)) return false;
  const type = types.find((t) => t.name === w.node?.type);
  return type?.effect === "changes" && !type.outputs.some((o) => o.name === "answer" && !o.execution);
}

const KEY_MAX = 60;

/** A value as a few words for a heading: text, a number, or an object's name (repo#number, key, title…); else none. */
export function shortValue(v: Json | undefined): string | undefined {
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  let s: string | undefined;
  if (typeof v === "string") s = v;
  else if (v && typeof v === "object" && !Array.isArray(v)) {
    if (typeof v.repo === "string" && (typeof v.number === "number" || typeof v.number === "string")) s = `${v.repo}#${v.number}`;
    else s = (["key", "identifier", "title", "name", "label", "url", "id"] as const).map((k) => v[k]).find((x): x is string => typeof x === "string" && x.trim() !== "");
  }
  s = s?.trim().replace(/\s+/g, " ");
  if (!s) return undefined;
  return s.length > KEY_MAX ? `${s.slice(0, KEY_MAX - 1)}…` : s;
}

/**
 * An approval's heading: what it will change, never the node id. The type's title, then its key input as the step got
 * it (`input`) or as typed: the first required data input that reads as a few words, else the first other one.
 */
export function approvalTitle(w: Waiting, types: NodeTypeInfo[], input?: Json): string | undefined {
  if (!isApproval(w, types)) return undefined;
  const type = types.find((t) => t.name === w.node?.type)!;
  const got = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const typed = (name: string) => {
    const v = w.node?.values?.[name];
    return typeof v === "string" && v.includes("{{") ? undefined : v;
  };
  const ports = type.inputs.filter((p) => !p.execution);
  const key = [...ports.filter((p) => p.required), ...ports.filter((p) => !p.required)]
    .map((p) => shortValue(got[p.name] ?? typed(p.name)))
    .find((x) => x !== undefined);
  const what = type.title ?? type.name;
  return key ? `${what} · ${key}` : what;
}

/** A sent answer as a few words for the card that says it went. */
const shortAnswer = (s: string) => {
  const one = s.trim().replace(/\s+/g, " ");
  return one.length > 80 ? `${one.slice(0, 79)}…` : one;
};

/**
 * How a waiting step's card answers it. "choices": one button each. "text": a text box and Send, sent as {answer}
 * (Spacesheep's ask, and any ask whose answer isn't structured). "json": the JSON form, only for an ask whose type
 * says its `answer` is an object or a list. "signal": not an ask (an event, a job, a timer): the JSON form, behind
 * its button.
 */
export type AnswerForm = { kind: "choices"; choices: Choice[] } | { kind: "text" } | { kind: "json" } | { kind: "signal" };

const STRUCTURED = new Set(["object", "array", "list"]);

export function answerFormFor(w: Waiting, types: NodeTypeInfo[]): AnswerForm {
  const choices = choicesFor(w, types);
  if (choices.length > 0) return { kind: "choices", choices };
  if (w.step.waitingOn?.on !== "answer") return { kind: "signal" };
  const answer = types.find((t) => t.name === w.node?.type)?.outputs.find((o) => o.name === "answer" && !o.execution);
  return answer?.type && STRUCTURED.has(answer.type) ? { kind: "json" } : { kind: "text" };
}

/** A typed answer's payload: the wait's match values, and the words as `answer`. */
export function textAnswer(w: Waiting, text: string): Json {
  return { ...((w.step.waitingOn?.match?.where ?? {}) as Record<string, Json>), answer: text };
}

/**
 * The question an ask puts: its `question` input as the step got it (`input`, from its step_started entry), else
 * the node's own typed value when it has no {{ refs }} left to fill. Undefined: none, so the card uses the label.
 */
export function questionOf(w: Waiting, input?: Json): string | undefined {
  const given = input && typeof input === "object" && !Array.isArray(input) ? input.question : undefined;
  if (typeof given === "string" && given.trim()) return given.trim();
  const typed = w.node?.values?.question;
  if (typeof typed === "string" && typed.trim() && !typed.includes("{{")) return typed.trim();
  return undefined;
}

export function WaitingPage(p: PageProps & { types: Loaded<NodeTypeInfo[]>; names?: WorkflowNames }) {
  const { client } = p;
  const now = useNow();
  const [filter, setFilter] = useState<"all" | WaitKind>("all");
  // Cards are drawn, and their runs read, a page at a time: the list itself is one ListRuns however many wait.
  const [show, setShow] = useState(WAITING_PAGE);
  // The list is drawn as soon as ListRuns answers, and each card is filled in as its run's view arrives.
  const [part, setPart] = useState<WaitingList | undefined>();
  const turn = useRef(0);
  const load = useLoad<WaitingList>(
    client,
    "waiting-list",
    (signal) => {
      const mine = ++turn.current;
      return client.waitingRuns({ ...(filter === "all" ? {} : { kind: filter }), show }, signal, (l) => mine === turn.current && !signal.aborted && setPart(l));
    },
    10_000,
  );
  const first = useRef(true);
  useEffect(() => {
    if (first.current) return void (first.current = false);
    load.reload();
  }, [filter, show]);
  const data = part ?? load.data;
  const rows = data?.rows ?? [];
  const items = useMemo(() => waitingSteps(data?.views ?? []), [data]);
  // the cards still to be filled in: runs shown whose view hasn't arrived
  const filling = useMemo(() => {
    const have = new Set((data?.views ?? []).map((v) => v.index.run));
    return (data?.shown ?? []).filter((r) => !have.has(r.run));
  }, [data]);
  const shown = items.filter((w) => filter === "all" || w.step.waitingOn?.on === filter);
  const counts = (k: string) => rows.filter((r) => waitKind(r) === k).length;
  // Past the 200 rows read there may be more: counts made from them are then "at least" and say so with a +.
  const plus = data?.more ? "+" : "";
  const total = data?.of ?? 0;
  const more = Math.min(WAITING_PAGE, total - show + (data?.ofMore ? WAITING_PAGE : 0));

  const timers = counts("time");
  return (
    <Page theme={p.theme} phone={p.phone} crumbs={[{ label: "Waiting on you" }]} loads={[load as Loaded<unknown>]} keys={[["⇥", "next"]]}>
      <div class="fw">
        <div class="ap-head">
          <ScreenTitle section>Waiting on you</ScreenTitle>
          {data && rows.length > 0 && (
            <p class="k-meta">
              {rows.length}{plus} waiting, {counts("answer") ? "questions first, " : ""}{rows.some((r) => r.deadline !== undefined) ? "soonest deadline first" : "longest wait first"}
            </p>
          )}
        </div>
        {data && rows.length > 0 && (
          <div class="ap-tools">
            <ul class="k-chips" aria-label="Show">
              {(["all", "answer", "event", "job", "time"] as const)
                .filter((k) => k === "all" || counts(k) > 0 || filter === k || data.more)
                .map((k) => (
                  <li key={k}>
                    <button
                      type="button"
                      class="k-chip"
                      aria-pressed={filter === k}
                      onClick={() => {
                        setFilter(k);
                        setShow(WAITING_PAGE);
                      }}
                    >
                      {k === "all" ? "All" : KINDS[k]}
                      {/* past the rows read, a kind with none among them may still have some: no number, not "0+" */}
                      {(k === "all" || counts(k) > 0 || !data.more) && <span class="ap-n">{k === "all" ? rows.length : counts(k)}{plus}</span>}
                    </button>
                  </li>
                ))}
            </ul>
          </div>
        )}
        <Stale load={load} />
        <Pending load={{ ...load, data }} what="waiting steps" skeleton={<SkelRows n={4} cols={3} />} />
        {data &&
          (shown.length === 0 && total === 0 ? (
            <div class="k-empty">
              <h2>{filter === "all" ? "Nothing is waiting on you" : `No ${KINDS[filter]!.toLowerCase()} waiting`}</h2>
              <p>{filter === "all" ? "When a run asks you something, waits for an event or sleeps on a timer, it shows here." : "Other kinds of waits are under All."}</p>
              <a class="k-btn" href="#/runs">
                See all runs
              </a>
            </div>
          ) : (
            <div class="ap-asks">
              {shown.map((w) => (
                <WaitCard key={`${w.view.index.run}/${w.step.step}`} client={client} w={w} types={p.types.data ?? []} names={p.names} now={now} say={p.say} onDone={load.reload} />
              ))}
              {filling.map((r) => {
                // As tall as the card that takes its place, so the list holds still as cards fill in: the same lines
                // (source and pill, heading, one line under it for all but a timer, the times, a row of buttons), each
                // an empty one of the real card's own elements, so it is as tall as theirs.
                const on = waitKind(r);
                return (
                  <article key={r.run} class="ink ap-ask ap-filling" aria-busy="true" aria-label={`${workflowLabel(r.workflow, p.names) || "(no workflow)"}, loading`}>
                    <p class="ap-src">
                      <a class="ap-link" href={`#/runs/${encodeURIComponent(r.run)}`}>
                        <b>{workflowLabel(r.workflow, p.names) || "(no workflow)"}</b> · <span class="mono">{shortRun(r.run)}</span>
                      </a>
                      <span class="fr-sep" aria-hidden="true">
                        {" · "}
                      </span>
                      <span class={`${pillClass(on)} fr-kind`}>{pillText(on)}</span>
                    </p>
                    <h2 class="ap-fill" aria-hidden="true">
                      <span class="skel" />
                    </h2>
                    {on !== "time" && (
                      <p class={`ap-fill${on === "answer" ? " ap-node" : ""}`} aria-hidden="true">
                        <span class="skel" />
                      </p>
                    )}
                    {/* the row says when the run last moved, which is when it began to wait, and its soonest deadline */}
                    <p class="k-meta">{fillingTimes(on, r, now)}</p>
                    <div class="ap-fill btn-row" aria-hidden="true">
                      <span class="skel" />
                    </div>
                  </article>
                );
              })}
              {more > 0 && (
                <p class="ap-note">
                  Showing {Math.min(show, total)} of {total}{data.ofMore ? "+" : ""}.{" "}
                  <button type="button" class="k-btn quiet" onClick={() => setShow(show + WAITING_PAGE)}>
                    Show {more} more
                  </button>
                </p>
              )}
              {filter === "all" && timers > 0 && timers < rows.length && <p class="ap-note">Runs sleeping on a timer are last: they wake on their own.</p>}
            </div>
          ))}
      </div>
    </Page>
  );
}

function WaitCard({ client, w, types, names, now, say, onDone }: { client: Client; w: Waiting; types: NodeTypeInfo[]; names?: WorkflowNames; now: number; say: (t: string, bad?: boolean) => void; onDone: () => void }) {
  const wait = w.step.waitingOn;
  const on = wait?.on ?? "event";
  const form0 = answerFormFor(w, types);
  const choices = form0.kind === "choices" ? form0.choices : [];
  const [open, setOpen] = useState(false);
  // The JSON form takes focus when it opens and gives it back to what opened it when it closes (Esc or Cancel).
  const form = useRef<HTMLTextAreaElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const openForm = (e: Event) => {
    opener.current = e.currentTarget as HTMLElement;
    setOpen(true);
  };
  const closeForm = () => {
    setOpen(false);
    requestAnimationFrame(() => (opener.current?.isConnected ? opener.current : article.current?.querySelector<HTMLElement>(".choices .k-btn"))?.focus());
  };
  const run = w.view.index.run;
  // The question as the step got it: its step_started input (wired or templated), fetched once and cached.
  const seq = on === "answer" && !isAsking(w.step) ? w.step.firstSeq : undefined;
  const [input, setInput] = useState<Json | undefined>(() => (seq ? client.cached<Json>(`payload:${run}:${seq}`)?.data : undefined));
  useEffect(() => {
    // what a step started with never changes: read once, and not at all when it's cached
    if (!seq || client.cached<Json>(`payload:${run}:${seq}`)) return;
    const ac = new AbortController();
    client.getPayload(run, seq, ac.signal).then(
      (v) => !ac.signal.aborted && setInput(v),
      () => {},
    );
    return () => ac.abort(); // the card left the screen: its read doesn't hold up the next screen's
  }, [run, seq]);
  const [text, setText] = useState("");
  const article = useRef<HTMLElement>(null);
  useEffect(() => {
    if (open) form.current?.focus();
  }, [open]);
  const [name, setName] = useState(wait?.match?.name ?? (on === "job" ? "job.done" : on === "answer" ? "answer" : ""));
  const [payload, setPayload] = useState(JSON.stringify(form0.kind === "json" ? { ...(wait?.match?.where ?? {}), answer: {} } : (wait?.match?.where ?? {}), null, 2));
  const [bad, setBad] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  // What was sent, once the engine took it: the card says so at once, though the step may still read as waiting until
  // the run moves on and the list drops it.
  const [answered, setAnswered] = useState<string | undefined>();
  const title = stepTitle(w.view, w.step);
  const approval = on === "answer" ? approvalTitle(w, types, input) : undefined;
  const question = approval ?? (on === "answer" ? questionOf(w, input) : undefined);

  const send = (sigName: string, body: Json | undefined, what: string, label: string) => {
    setBusy(true);
    setBad(undefined);
    client.signal(run, { id: `ui_${Date.now().toString(36)}`, name: sigName, ...(body !== undefined ? { payload: body } : {}) }).then(
      () => {
        setBusy(false);
        setAnswered(label);
        say(what);
        onDone();
        // the run takes a moment to move on: look again, so the card leaves the list
        setTimeout(onDone, 1500);
      },
      (e: Error) => {
        setBusy(false);
        setBad(errorText(e));
      },
    );
  };
  const sendJson = () => {
    if (!name.trim()) return setBad("A signal needs a name.");
    let body: Json | undefined;
    try {
      body = payload.trim() ? (JSON.parse(payload) as Json) : undefined;
    } catch (e) {
      return setBad(`Payload isn't JSON: ${(e as Error).message}`);
    }
    send(name.trim(), body, `Sent “${name.trim()}”`, name.trim());
  };
  const sendText = () => {
    if (!text.trim()) return setBad("Write an answer first.");
    send(wait?.match?.name ?? "answer", textAnswer(w, text.trim()), `Answered “${shortAnswer(text)}”`, text.trim());
  };

  const left = w.step.deadline ? w.step.deadline - now : undefined;
  const when = on === "time" ? (wait?.until ? `Wakes in ${fmtDur(wait.until - now)}` : "Wakes on time") : outText(left);

  const pill = pillClass(on);
  const soon = left !== undefined && left < 3600e3 && on !== "time";

  return (
    <article ref={article} class="ink ap-ask" data-run={run} data-step={w.step.step} aria-label={`${question ?? title}, ${KIND[on]}`}>
      <p class="ap-src">
        <a class="ap-link" href={`#/runs/${encodeURIComponent(run)}`}>
          <b>{workflowLabel(w.view.index.workflow, names) || "(no workflow)"}</b> · <span class="mono">{shortRun(run)}</span>
        </a>
        <span class="fr-sep" aria-hidden="true">
          {" · "}
        </span>
        {answered !== undefined ? (
          <span class="pill pill-done fr-kind">{on === "answer" ? "Answered" : "Sent"}</span>
        ) : (
          <span class={`${pill} fr-kind`}>{pillText(on)}</span>
        )}
      </p>
      <h2>{question ?? title}</h2>
      {question && question !== title && <p class="ap-node">{title}</p>}
      {on === "job" && wait?.job && (
        <p>
          Handed off as job <span class="mono">{wait.job}</span>. It wakes when the job reports back, or send its result here.
        </p>
      )}
      {on === "event" && wait?.match && (
        <p>
          Wakes on an event named <span class="mono">{wait.match.name}</span>
          {wait.match.where && Object.keys(wait.match.where).length > 0 && " whose payload has the values below"}.
        </p>
      )}
      {isAsking(w.step) && <p>The step's last try may or may not have worked. Retry it, skip it, or fail the run.</p>}
      {approval && <p>Yes lets this change go ahead. No fails the step and changes nothing.</p>}
      <p class="k-meta">
        {sinceText(on, w.step.startedAt, now)} · <span class={`timer${soon ? " soon" : ""}`}>{when}</span>
      </p>
      {answered !== undefined && (
        <p class="ap-answered" role="status">
          {on === "answer" ? "Answered" : "Sent"} <b>“{shortAnswer(answered)}”</b>. The run goes on from here.{" "}
          <a class="ap-link" href={`#/runs/${encodeURIComponent(run)}`}>
            Open the run
          </a>
        </p>
      )}
      {answered === undefined && choices.length > 0 && (
        <div class="btn-row choices">
          {choices.map((c, i) => (
            <button
              key={c.label}
              type="button"
              class={`k-btn${/^(fail|reject|decline)$/i.test(c.label) ? " danger" : i === 0 ? " primary" : " line"}`}
              disabled={busy}
              onClick={() => send("answer", c.payload, `Answered “${c.label}”`, c.label)}
            >
              {c.label}
            </button>
          ))}
        </div>
      )}
      {answered === undefined && form0.kind === "text" && (
        <form
          class="ap-answer"
          onSubmit={(e) => {
            e.preventDefault();
            sendText();
          }}
        >
          <textarea
            aria-label={`Your answer to “${question ?? title}”`}
            placeholder="Your answer"
            rows={2}
            value={text}
            disabled={busy}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                sendText();
              }
            }}
          />
          <div class="btn-row choices">
            <button type="submit" class="k-btn primary" disabled={busy}>
              {busy ? "Sending…" : "Send"}
            </button>
          </div>
        </form>
      )}
      {answered === undefined && (form0.kind === "json" || form0.kind === "signal") && !open && (
        <div class="btn-row choices">
          <button type="button" class="k-btn line" onClick={openForm}>
            {on === "job" ? "Send its result…" : on === "event" ? "Send the event…" : on === "answer" ? "Answer with JSON…" : "Send a signal…"}
          </button>
        </div>
      )}
      {answered === undefined && open && (
        <div
          class="sigform"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              closeForm();
            }
          }}
        >
          <label>
            Name
            <input class="mono" value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
          </label>
          <label>
            Payload (JSON)
            <textarea ref={form} value={payload} onInput={(e) => setPayload((e.target as HTMLTextAreaElement).value)} />
          </label>
          <div class="btn-row">
            <button type="button" class="k-btn" disabled={busy} onClick={sendJson}>
              {busy ? "Sending…" : "Send"}
            </button>
            <button type="button" class="k-btn line" onClick={closeForm}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {bad && (
        <p class="said fr-bad" role="alert">
          {bad}
        </p>
      )}
    </article>
  );
}
