// What the screens show, worked out from the engine's answers: pure functions, tested in test/model.test.ts.
import type { GraphNode, JournalEntry, RunIndexRow, RunStatus, RunView, StepView } from "@buffaflow/core";

// ---------- formatting ----------

const S = 1000;
const M = 60 * S;
const H = 60 * M;
const D = 24 * H;
/** Joins a number to its unit, and a duration's two parts, so "1 d 23 h" stays on one line. */
const NB = "\u00a0";

/** "180 ms", "9.8 s" (non-breaking spaces throughout: one duration never wraps), "60 s", "3 m 12 s", "2 h 4 m", "3 d 2 h". */
export function fmtDur(ms: number): string {
  ms = Math.max(0, Math.round(ms));
  if (ms < S) return `${ms}${NB}ms`;
  if (ms < 10 * S) return `${(ms / S).toFixed(1).replace(/\.0$/, "")}${NB}s`;
  if (ms < 100 * S) return `${Math.round(ms / S)}${NB}s`;
  // round to the smaller unit first, then split, so 23 h 59 m 40 s says "1 d", not "23 h 60 m"
  const two = (n: number, per: number, big: string, small: string) => {
    const a = Math.floor(n / per);
    const b = n % per;
    return b ? `${a}${NB}${big}${NB}${b}${NB}${small}` : `${a}${NB}${big}`;
  };
  const secs = Math.round(ms / S);
  if (secs < 3600) return two(secs, 60, "m", "s");
  const mins = Math.round(ms / M);
  if (mins < 1440) return two(mins, 60, "h", "m");
  return two(Math.round(ms / H), 24, "d", "h");
}

/** An axis tick: time since the run started. "0 s", "30 s", "1 m", "1 m 30", "2 h", "3 d 4 h". */
export function fmtOffset(ms: number): string {
  if (ms < M) return ms < S && ms > 0 ? `${Math.round(ms)}${NB}ms` : `${Math.round(ms / S)}${NB}s`;
  if (ms < H) {
    const m = Math.floor(ms / M);
    const s = Math.round((ms % M) / S);
    return s ? `${m}${NB}m${NB}${s}` : `${m}${NB}m`;
  }
  return fmtDur(ms);
}

const pad = (n: number) => String(n).padStart(2, "0");
export const fmtClock = (t: number) => {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
export const fmtClockS = (t: number) => `${fmtClock(t)}:${pad(new Date(t).getSeconds())}`;

/** A time people read at a glance: "10:45" today, "Mon 10:45" this week, "3 Dec" before. */
export function fmtWhen(t: number, now: number): string {
  const d = new Date(t);
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) return fmtClock(t);
  if (now - t < 6 * D) return `${d.toLocaleDateString("en-GB", { weekday: "short" })} ${fmtClock(t)}`;
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/** How long ago: "now", "5 m", "2 h", "1 d". */
export function fmtAge(t: number, now: number): string {
  const ms = now - t;
  if (ms < M) return "now";
  if (ms < H) return `${Math.floor(ms / M)}${NB}m`;
  if (ms < D) return `${Math.floor(ms / H)}${NB}h`;
  return `${Math.floor(ms / D)}${NB}d`;
}

/** The list's right-hand column: when it failed or finished, how long it has waited, "now" while it runs. */
export function railTime(r: RunIndexRow, now: number): string {
  if (r.status === "running") return "now";
  if (r.status === "waiting") return fmtAge(r.updatedAt, now);
  return fmtWhen(r.endedAt ?? r.updatedAt, now);
}

export const STATUS_LABEL: Record<RunStatus, string> = { running: "Running", waiting: "Waiting", done: "Done", failed: "Failed", cancelled: "Cancelled" };

const STEP_WORD: Record<StepView["status"], string> = {
  done: "Done",
  failed: "Failed",
  timed_out: "Timed out",
  waiting: "Waiting",
  running: "Running",
  not_run: "Not run",
  skipped: "Skipped",
  cancelled: "Stopped",
};

/** A run's or step's status in words, for what only a colour shows (said to screen readers). */
export function statusWord(status: RunStatus | StepView["status"]): string {
  return (STATUS_LABEL as Record<string, string>)[status] ?? STEP_WORD[status as StepView["status"]] ?? status;
}

/** One meaning, one look: the CSS state class for a run or step status. */
export function stateClass(status: RunStatus | StepView["status"]): string {
  switch (status) {
    case "done":
      return "s-done";
    case "failed":
    case "timed_out":
      return "s-failed";
    case "waiting":
      return "s-waiting";
    case "running":
      return "s-running";
    default:
      return "s-idle";
  }
}

// ---------- the runs list ----------

export type Chip = "look" | "all" | RunStatus;

export interface ListFilter {
  chip: Chip;
  workflow: string; // "" for every workflow
  query: string;
}

const needsLook = (r: RunIndexRow) => r.status === "failed" || r.status === "waiting";

/** Newest first: the list's order. The Needs you and Failed chips pick those out; sorting them first hid today's runs
 *  below a day of old failures (James, ch_90837 [94842]). */
export function sortRuns(rows: RunIndexRow[]): RunIndexRow[] {
  return [...rows].sort((a, b) => b.startedAt - a.startedAt);
}

/** A workflow's name by its id, from the library's list: only those with a name of their own. */
export type WorkflowNames = ReadonlyMap<string, string>;

export function workflowNames(list?: ReadonlyArray<{ id: string; name?: string }>): WorkflowNames {
  return new Map((list ?? []).filter((w) => w.name?.trim()).map((w) => [w.id, w.name!.trim()]));
}

/** What a run's workflow is called on screen: its name, else its id (no library, or no name). The id stays the key. */
export function workflowLabel(id: string, names?: WorkflowNames): string {
  return names?.get(id) || id;
}

/** The query finds a run by its workflow's name as well as its id, its run id and its summary. */
export function filterRuns(rows: RunIndexRow[], f: ListFilter, names?: WorkflowNames): RunIndexRow[] {
  const q = f.query.trim().toLowerCase();
  const has = (s: string | undefined) => !!s && s.toLowerCase().includes(q);
  return rows.filter(
    (r) =>
      (f.chip === "all" || (f.chip === "look" ? needsLook(r) : r.status === f.chip)) &&
      (!f.workflow || r.workflow === f.workflow) &&
      (!q || has(r.workflow) || has(names?.get(r.workflow)) || has(r.run) || has(r.summary)),
  );
}

export function chipCounts(rows: RunIndexRow[], f: ListFilter, names?: WorkflowNames): Record<Chip, number> {
  const base = filterRuns(rows, { ...f, chip: "all" }, names);
  const c: Record<Chip, number> = { look: 0, all: base.length, running: 0, waiting: 0, done: 0, failed: 0, cancelled: 0 };
  for (const r of base) {
    c[r.status]++;
    if (needsLook(r)) c.look++;
  }
  return c;
}

/**
 * A step that hit an unknown outcome waits on a person's answer {step, decision: retry | skip | fail}
 * (docs/semantics.md, section 6): Retry step works on it, and Event can send the answer.
 */
export function isAsking(s: StepView): boolean {
  const w = s.waitingOn;
  return s.status === "waiting" && w?.on === "answer" && (w.match?.where as { step?: string } | undefined)?.step === s.step;
}

/** The engine's "<step>: <message>" with the step in people's words: "each_commit[6].summarise: x" -> "summarise 7: x". */
export function prettySummary(summary: string): string {
  const m = /^([a-z][\w.[\]#]*): (.*)$/s.exec(summary);
  if (!m) return summary;
  const step = m[1]!;
  const node = (step.split(".").pop() ?? step).replace(/\[\d+\]$/, "").replace(/_/g, " ");
  const i = itemIndex(step);
  const name = node.charAt(0).toUpperCase() + node.slice(1);
  return `${name}${i !== undefined ? ` ${i + 1}` : ""}: ${m[2]}`;
}

/** A run's status pill: one meaning, one look (focus.css's .pill-*). */
export function runPill(status: RunStatus): { cls: string; label: string } {
  const cls = { failed: "pill-bad", waiting: "pill-wait", running: "pill-run", done: "pill-done", cancelled: "pill-cancel" }[status];
  return { cls: `pill ${cls}`, label: status === "waiting" ? "Waiting" : STATUS_LABEL[status] };
}

/** The table's Started column: "00:27:04" today, "yesterday 23:58", "Mon 10:45" this week, "3 Dec" before. */
export function fmtStarted(t: number, now: number): string {
  const d = new Date(t);
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) return fmtClockS(t);
  const y = new Date(now - D);
  if (d.toDateString() === y.toDateString()) return `yesterday ${fmtClock(t)}`;
  return fmtWhen(t, now);
}

/** How long a run took, or has taken so far. */
export const runTook = (r: RunIndexRow, now: number) => fmtDur((r.endedAt ?? now) - r.startedAt);

/** The table's Now at column: what failed or what it waits on, else where it got to. */
export function nowAt(r: RunIndexRow): string {
  if (r.summary) return prettySummary(r.summary);
  if (r.status === "done") return `Done · ${r.steps} step${r.steps === 1 ? "" : "s"}`;
  if (r.status === "cancelled") return "Cancelled";
  return `${r.steps} step${r.steps === 1 ? "" : "s"} done`;
}

/** A short form of a run id for headers: the last 6 characters. */
export const shortRun = (id: string) => `r_${id.slice(-6).toLowerCase()}`;

// ---------- the timeline ----------

export type SegKind = "run" | "done" | "fail" | "wait" | "gap" | "cancel";

export interface Seg {
  kind: SegKind;
  from: number;
  to: number;
  attempt?: number;
  /** Still going: it ends at `now`. */
  open?: boolean;
  /** Before a retry or reset of the step. */
  old?: boolean;
  message?: string;
}

/** Each step's bars, from its journal entries: one per attempt, the backoff between them, and its waits. */
export function buildSegments(events: JournalEntry[], now: number): Map<string, Seg[]> {
  const out = new Map<string, Seg[]>();
  const list = (s: string) => {
    let l = out.get(s);
    if (!l) out.set(s, (l = []));
    return l;
  };
  const open = (s: string) => list(s).findLast((x) => x.open);
  const close = (s: string, at: number, kind?: SegKind, message?: string) => {
    const g = open(s);
    if (!g) return;
    g.open = false;
    g.to = at;
    if (kind) g.kind = kind;
    if (message) g.message = message;
  };
  let endedAt: number | undefined;
  for (const e of events) {
    switch (e.type) {
      case "step_started":
        close(e.step, e.at);
        list(e.step).push({ kind: "run", from: e.at, to: e.at, attempt: e.attempt, open: true });
        break;
      case "step_done":
        close(e.step, e.at, open(e.step)?.kind === "wait" ? "wait" : "done");
        break;
      case "step_waiting":
        close(e.step, e.at, "done");
        list(e.step).push({ kind: "wait", from: e.at, to: e.at, open: true });
        break;
      case "signal_taken":
      case "step_timed_out":
        close(e.step, e.at, "wait");
        break;
      case "step_failed":
        close(e.step, e.at, "fail", e.message);
        if ("retryAt" in e.then) list(e.step).push({ kind: "gap", from: e.at, to: e.then.retryAt });
        else if ("ask" in e.then) list(e.step).push({ kind: "wait", from: e.at, to: e.at, open: true });
        break;
      case "step_reset":
        close(e.step, e.at, "cancel");
        for (const g of list(e.step)) g.old = true;
        endedAt = undefined;
        break;
      case "run_ended":
        endedAt = e.at;
        for (const [s, l] of out) {
          if (l.some((g) => g.open)) close(s, e.at, open(s)?.kind === "wait" ? "wait" : "cancel");
          for (const g of l) if (g.kind === "gap" && g.to > e.at) g.to = e.at;
        }
        break;
      default:
        break;
    }
  }
  for (const l of out.values()) for (const g of l) if (g.open) g.to = Math.max(g.from, endedAt ?? now);
  return out;
}

export interface Tick {
  x: number; // 0..1 of the track
  label: string;
}
export interface Break {
  x0: number;
  x1: number;
  label: string; // how long the squashed span is
}
export interface Scale {
  t0: number;
  t1: number;
  x: (t: number) => number;
  ticks: Tick[];
  breaks: Break[];
}

const PAD = 0.02;
const BREAK_W = 0.05;
/** A quiet span this long, and this share of the run's time not yet squashed, is squashed into a break mark. */
export const SQUASH_MIN = 5 * M;
const SQUASH_SHARE = 0.25;
const STEPS = [100, 200, 500, S, 2 * S, 5 * S, 10 * S, 15 * S, 30 * S, M, 2 * M, 5 * M, 10 * M, 15 * M, 30 * M, H, 2 * H, 6 * H, 12 * H, D, 2 * D, 7 * D];

/**
 * The time axis: linear, except that quiet spans (nothing but waits) of SQUASH_MIN and over a quarter of the run
 * are squashed to a fixed-width break, so a wait of days doesn't flatten the seconds of work around it.
 */
export function buildScale(segs: Seg[], t0: number, t1: number, zoom = 1, ticksPerScreen = 8): Scale {
  t1 = Math.max(t1, t0 + 1);
  const busy = segs
    .filter((g) => g.kind !== "wait")
    .map((g) => [Math.max(t0, g.from), Math.min(t1, Math.max(g.to, g.from))] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const b of busy) {
    const last = merged.at(-1);
    if (last && b[0] <= last[1]) last[1] = Math.max(last[1], b[1]);
    else merged.push([...b]);
  }
  const gaps: Array<[number, number]> = [];
  let cur = t0;
  for (const [a, b] of merged) {
    if (a > cur) gaps.push([cur, a]);
    cur = Math.max(cur, b);
  }
  if (t1 > cur) gaps.push([cur, t1]);
  const total = t1 - t0;
  // longest first: each squash shrinks what's left, so a day's wait after a 3-day one goes too
  const squashed: Array<[number, number]> = [];
  let left = total;
  for (const g of [...gaps].sort((p, q) => q[1] - q[0] - (p[1] - p[0]))) {
    const len = g[1] - g[0];
    if (len < SQUASH_MIN || len < SQUASH_SHARE * left) break;
    squashed.push(g);
    left -= len;
  }
  squashed.sort((p, q) => p[0] - q[0]);
  const squashedMs = squashed.reduce((s, [a, b]) => s + (b - a), 0);
  const linear = Math.max(1, total - squashedMs);
  const width = 1 - 2 * PAD - squashed.length * BREAK_W;

  /** Linear time before t: real time minus the squashed time before it. */
  const lin = (t: number) => {
    let l = t - t0;
    for (const [a, b] of squashed) if (t > a) l -= Math.min(t, b) - a;
    return l;
  };
  const x = (t: number) => {
    t = Math.min(Math.max(t, t0), t1);
    let breaksBefore = 0;
    for (const [a, b] of squashed) {
      if (t >= b) breaksBefore += 1;
      else if (t > a) breaksBefore += (t - a) / (b - a);
    }
    return PAD + (lin(t) / linear) * width + breaksBefore * BREAK_W;
  };

  const breaks: Break[] = squashed.map(([a, b]) => ({ x0: x(a), x1: x(b), label: fmtDur(b - a) }));
  const step = STEPS.find((s) => linear / s <= ticksPerScreen * zoom) ?? STEPS.at(-1)!;
  const ticks: Tick[] = [];
  // walk linear time, mapping back to real time across the squashed spans
  for (let l = 0; l <= linear + 1; l += step) {
    let t = t0 + l;
    for (const [a, b] of squashed) if (t > a) t += b - a;
    const tx = x(Math.min(t, t1));
    const room = 0.5 / ticksPerScreen; // a label's half-width, about: keep ticks clear of a break's label
    if (breaks.some((br) => tx > br.x0 - room && tx < br.x1 + room)) continue;
    ticks.push({ x: tx, label: fmtOffset(t - t0) });
  }
  return { t0, t1, x, ticks, breaks };
}

// ---------- rows ----------

export interface Row {
  key: string;
  depth: number;
  label: string;
  hint: string; // the node type, short
  status: StepView["status"];
  /** The steps on this row: one, or several finished For-each items packed onto one lane. */
  steps: StepView[];
  /** Has For-each items under it: drawn as a thin span over them, its status theirs. */
  container: boolean;
  span?: [number, number];
  meta?: string; // "11 ✓ 1 ✕ · 4 at once"
  /** A packed row's For-each items, numbered from 1: in its hover and the step panel, not its label. */
  items?: number[];
}

const PROBLEM = new Set<StepView["status"]>(["failed", "timed_out", "waiting", "running", "cancelled"]);
/** An iteration of a For each, `send[3]`: bookkeeping the engine closes at once, not a row of its own. */
const isIteration = (step: string) => /\]$/.test(step);
/** Steps of one body node across a For each's iterations: `send[3].fmt` -> `send[].fmt`. */
const groupKey = (step: string) => step.replace(/\[\d+\](?=[^[]*$)/, "[]");
const depthOf = (step: string) => (step.match(/\[\d+\]/g) ?? []).length;
/** The iteration a body step is in (its innermost For each), from 0: `send[3].fmt` -> 3. */
export const itemIndex = (step: string) => {
  const all = step.match(/\[(\d+)\]/g);
  return all ? Number(all.at(-1)!.slice(1, -1)) : undefined;
};
/** "1–4", "5, 6, 8": item numbers from 1, runs of 3 or more as a range. */
export function itemRanges(ns: number[]): string {
  const s = [...ns].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < s.length; ) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j]! + 1) j++;
    if (j - i >= 2) parts.push(`${s[i]}–${s[j]}`);
    else for (let k = i; k <= j; k++) parts.push(String(s[k]));
    i = j + 1;
  }
  return parts.join(", ");
}

/** A packed lane's items in its label, so lanes of the same size differ: "items 1–2", "items 3, 7, 11", long lists cut. */
export function laneItems(items: number[]): string {
  const s = [...items].sort((a, b) => a - b);
  const run = s.every((n, i) => i === 0 || n === s[i - 1]! + 1);
  const all = run ? `${s[0]}–${s.at(-1)}` : itemRanges(s);
  if (all.length <= 18) return `items ${all}`;
  const parts = all.split(", ");
  let head = "";
  for (const p of parts) {
    if ((head ? `${head}, ${p}` : p).length > 14) break;
    head = head ? `${head}, ${p}` : p;
  }
  return `items ${head}… (${s.length})`;
}

const shortType = (t: string) => t.replace(/^spacesheep\./, "");

export function nodeLabel(nodes: GraphNode[], node: string): string {
  return nodes.find((n) => n.id === node)?.label ?? node;
}

/** The step's name for people: "Summarise · 7 of 12". */
export function stepTitle(view: RunView, step: StepView): string {
  const label = nodeLabel(view.graph.nodes, step.node);
  const i = itemIndex(step.step);
  if (i === undefined) return label;
  // The For each's own count (its items, started or not); an engine without it: the items started so far.
  const loop = step.step.replace(/\[\d+\][^[]*$/, "");
  const total =
    view.steps.find((s) => s.step === loop)?.items ?? view.steps.filter((s) => groupKey(s.step) === groupKey(step.step)).length;
  return `${label} · ${i + 1} of ${total}`;
}

/** Most of the steps that overlap at one time. */
function maxConcurrent(spans: Array<[number, number]>): number {
  const pts = spans.flatMap(([a, b]) => [[a, 1] as const, [b, -1] as const]).sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  let cur = 0;
  let best = 0;
  for (const [, d] of pts) best = Math.max(best, (cur += d));
  return best;
}

/**
 * One row per step, in start order. A For-each's items go under it: each item with a problem on a row of its own,
 * the finished ones packed onto as few rows as fit without overlapping ("Summarise · 4 items": the rows show what
 * ran at once; which items is in the row's hover and the step panel).
 */
export function buildRows(view: RunView, segs: Map<string, Seg[]>): Row[] {
  const nodes = view.graph.nodes;
  const node = (id: string) => nodes.find((n) => n.id === id);
  const rows: Row[] = [];
  const seen = new Set<string>();
  /** Every body step under each For each, across its body nodes: its counts are per item, not per body node. */
  const body = new Map<Row, StepView[]>();
  const span = (s: StepView): [number, number] => {
    const l = (segs.get(s.step) ?? []).filter((g) => !g.old);
    return [l[0]?.from ?? s.startedAt ?? 0, l.at(-1)?.to ?? s.endedAt ?? s.startedAt ?? 0];
  };

  for (const s of view.steps) {
    if (seen.has(s.step) || isIteration(s.step)) continue;
    const depth = depthOf(s.step);
    if (depth === 0) {
      seen.add(s.step);
      rows.push({ key: s.step, depth, label: nodeLabel(nodes, s.node), hint: shortType(node(s.node)?.type ?? ""), status: s.status, steps: [s], container: false });
      continue;
    }
    const key = groupKey(s.step);
    const members = view.steps.filter((x) => groupKey(x.step) === key);
    members.forEach((m) => seen.add(m.step));
    const label = nodeLabel(nodes, s.node);
    const group: Row[] = [];
    for (const m of members.filter((x) => PROBLEM.has(x.status))) {
      const i = itemIndex(m.step)! + 1;
      group.push({ key: m.step, depth, label: `${label} ${i}${m.attempts > 1 ? ` · ${m.attempts} tries` : ""}`, hint: "", status: m.status, steps: [m], container: false });
    }
    const lanes: StepView[][] = [];
    for (const m of members.filter((x) => !PROBLEM.has(x.status)).sort((a, b) => span(a)[0] - span(b)[0])) {
      const lane = lanes.find((l) => span(l.at(-1)!)[1] <= span(m)[0]);
      if (lane) lane.push(m);
      else lanes.push([m]);
    }
    for (const lane of lanes) {
      const status = lane.every((m) => m.status === "done") ? "done" : lane[0]!.status;
      const items = lane.map((m) => itemIndex(m.step)! + 1).sort((a, b) => a - b);
      const name = items.length === 1 ? `${label} ${items[0]}` : `${label} · ${laneItems(items)}`;
      group.push({ key: lane[0]!.step, depth, label: name, hint: "", status, steps: lane, container: false, items });
    }
    group.sort((a, b) => span(a.steps[0]!)[0] - span(b.steps[0]!)[0]);

    // the For-each this group belongs to: the nearest row above, one level up
    const parent = rows.findLast((r) => r.depth === depth - 1);
    if (parent) {
      parent.container = true;
      // the For each closes as soon as it starts its iterations: what it shows is its items'
      const spans = members.filter((m) => m.startedAt).map(span);
      if (spans.length) {
        const from = Math.min(...spans.map((x) => x[0]), span(parent.steps[0]!)[0]);
        const to = Math.max(...spans.map((x) => x[1]), parent.span?.[1] ?? 0);
        parent.span = [from, to];
      }
      for (const st of ["failed", "timed_out", "waiting", "running"] as const) {
        if (members.some((m) => m.status === st)) {
          parent.status = st === "timed_out" ? "failed" : st;
          break;
        }
      }
      const all = [...(body.get(parent) ?? []), ...members];
      body.set(parent, all);
      // per item: done when all its body steps are, failed when one of them is; spans from its first start to last end
      const items = new Map<string, StepView[]>();
      for (const m of all) {
        const it = m.step.slice(0, m.step.lastIndexOf("]") + 1);
        items.set(it, [...(items.get(it) ?? []), m]);
      }
      const its = [...items.values()];
      const ok = its.filter((l) => l.every((m) => m.status === "done")).length;
      const bad = its.filter((l) => l.some((m) => m.status === "failed" || m.status === "timed_out")).length;
      const conc = maxConcurrent(
        its.filter((l) => l.some((m) => m.startedAt)).map((l) => {
          const sp = l.filter((m) => m.startedAt).map(span);
          return [Math.min(...sp.map((x) => x[0])), Math.max(...sp.map((x) => x[1]))] as [number, number];
        }),
      );
      parent.meta = [ok && `${ok} ✓`, bad && `${bad} ✕`].filter(Boolean).join(" ") + (conc > 1 ? ` · ${conc} at once` : "");
    }
    rows.push(...group);
  }
  return rows;
}

/** The row to open a run on: its failed step, else what it waits on, else what runs, else the first. */
export function defaultRow(rows: Row[]): number {
  const order: StepView["status"][] = ["failed", "timed_out", "waiting", "running"];
  for (const st of order) {
    // the innermost one: a For-each's failed item, not the For-each
    const i = rows.findLastIndex((r) => r.status === st && !r.container);
    if (i >= 0) return i;
    const j = rows.findIndex((r) => r.status === st);
    if (j >= 0) return j;
  }
  return 0;
}

/** Total time a row's steps spent running (finished attempts and the open one). */
export function busyMs(segs: Seg[]): number {
  return segs.filter((g) => !g.old && (g.kind === "done" || g.kind === "fail" || g.kind === "run")).reduce((s, g) => s + (g.to - g.from), 0);
}
