// Runs for the mock server: journals in the contract's format, timed relative to `now` so they look fresh.
// Journals from the core's testdata/golden (*.jsonl, one JournalEntry a line) are added when there are any.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Graph, GraphNode, JournalEntry, Json, NewEntry, WaitSpec } from "../../core/src/contract.ts";
import type { MockRun } from "./derive.ts";

const S = 1000;
const M = 60 * S;
const H = 60 * M;
const D = 24 * H;

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** "run_" + 26 chars, ULID-like: 10 of time, 16 random, so ids sort by start time. */
export function runId(at: number): string {
  let t = "";
  for (let n = Math.floor(at), i = 0; i < 10; i++, n = Math.floor(n / 32)) t = B32[n % 32] + t;
  let r = "";
  for (let i = 0; i < 16; i++) r += B32[Math.floor(Math.random() * 32)];
  return `run_${t}${r}`;
}

/** Builds one run's journal, numbering entries as a store would. */
export class Journal {
  entries: JournalEntry[] = [];
  readonly run: string;
  constructor(run: string) {
    this.run = run;
  }
  add(e: NewEntry): this {
    this.entries.push({ ...e, seq: this.entries.length + 1 } as JournalEntry);
    return this;
  }
  start(at: number, graph: Graph, input: Json, scope = "aurelio"): this {
    return this.add({ type: "run_started", at, format: 1, run: this.run, scope, graph, input, nodeTypes: {} });
  }
  /** A step that runs once and finishes: step_started then step_done. */
  step(step: string, at: number, ms: number, input: Record<string, Json>, outputs: Record<string, Json>, next: string[] = [], port = "then"): this {
    this.add({ type: "step_started", at, step, node: nodeId(step), input, key: `${this.run}/${step}`, attempt: 1 });
    return this.add({ type: "step_done", at: at + ms, step, outputs, port, next });
  }
  started(step: string, at: number, input: Record<string, Json>, attempt = 1): this {
    return this.add({ type: "step_started", at, step, node: nodeId(step), input, key: `${this.run}/${step}`, attempt });
  }
  done(step: string, at: number, outputs: Record<string, Json>, next: string[] = []): this {
    return this.add({ type: "step_done", at, step, outputs, port: "then", next });
  }
  wait(step: string, at: number, wait: WaitSpec, deadline: number | null): this {
    return this.add({ type: "step_waiting", at, step, wait, deadline });
  }
  end(at: number, status: "done" | "failed" | "cancelled", reason?: string, outputs?: Record<string, Json>): this {
    return this.add({ type: "run_ended", at, status, ...(reason ? { reason } : {}), ...(outputs ? { outputs } : {}) });
  }
}

const nodeId = (step: string) => (step.split(".").pop() ?? step).replace(/\[\d+\]$/, "");
const n = (id: string, type: string, label: string, extra: Partial<GraphNode> = {}): GraphNode => ({ id, type, label, ...extra });
const graph = (nodes: GraphNode[]): Graph => ({
  nodes,
  wires: nodes.slice(1).map((to, i) => ({ from: { node: nodes[i]!.id, port: "then" }, to: { node: to.id, port: "run" } })),
  version: "v3",
});

export const graphs = {
  releaseNotes: graph([
    n("pr_merged", "trigger", "PR merged"),
    n("get_pr", "record.get", "Get PR"),
    n("list_commits", "github", "List commits"),
    n("each_commit", "flow.for_each", "For each commit", { values: { concurrency: 4 } }),
    n("summarise", "model", "Summarise", { retry: { maxAttempts: 3, initialInterval: "4s" }, timeout: "60s" }),
    n("join", "flow.join", "Join"),
    n("draft", "model", "Draft notes"),
    n("ask", "ask", "Ask James"),
    n("post", "post", "Post to #releases"),
  ]),
  invoice: graph([
    n("schedule", "trigger", "Every morning"),
    n("fetch", "http", "Fetch invoices"),
    n("total", "code", "Add up totals"),
    n("write", "record.set", "Write to sheet"),
  ]),
  digest: graph([
    n("weekly", "trigger", "Monday 08:00"),
    n("collect", "record.list", "Collect posts"),
    n("render", "box", "Render digest"),
    n("send", "mail", "Send digest"),
  ]),
  handoff: graph([
    n("asked", "trigger", "Asked for a build"),
    n("plan", "model", "Plan the work"),
    n("solid", "machine", "Hand off to Solid"),
    n("report", "post", "Report back"),
  ]),
  onboard: graph([
    n("joined", "trigger", "Member joined"),
    n("welcome", "post", "Welcome post"),
    n("ask_intro", "ask", "Ask for an intro"),
    n("make_profile", "record.set", "Make profile"),
    n("week_later", "flow.wait", "A week later", { values: { duration: "7d" } }),
    n("check_in", "post", "Check in"),
  ]),
  triage: graph([
    n("opened", "trigger", "Issue opened"),
    n("classify", "model", "Classify"),
    n("label", "github", "Add labels"),
    n("assign", "record.get", "Find an owner"),
    n("notify", "post", "Tell the owner"),
  ]),
  moveCard: graph([n("merged", "trigger", "PR merged"), n("find", "record.get", "Find card"), n("move", "record.set", "Move card")]),
  reminder: graph([n("daily", "trigger", "Every day 08:00"), n("post", "post", "Post reminder")]),
} satisfies Record<string, Graph>;

/** The "Release notes" run of design B: 12 commits summarised 4 at once, commit 7 times out 3 times. */
function releaseNotes(t0: number): MockRun {
  const j = new Journal(runId(t0));
  j.start(t0, graphs.releaseNotes, { pr: 2342, title: "Rename maker field", repo: "aurelio/spacesheep" });
  j.step("pr_merged", t0, 40, {}, { pr: 2342 }, ["get_pr"]);
  j.step("get_pr", t0 + 60, 180, { pr: 2342 }, { title: "Rename maker field", author: "jamescalam", commits: 12 }, ["list_commits"]);
  j.step("list_commits", t0 + 300, 640, { pr: 2342 }, { commits: 12 }, ["each_commit"]);
  // the For each closes at once, starting its first iterations (docs/semantics.md, section 4)
  j.started("each_commit", t0 + 1000, { items: 12, concurrency: 4 });
  j.add({ type: "step_done", at: t0 + 1000, step: "each_commit", outputs: { count: 12 }, port: "each", next: ["each_commit[0]", "each_commit[1]", "each_commit[2]", "each_commit[3]"] });
  const commits = ["4be01d9", "c11a0f2", "e8d2b31", "0f9ac44", "77b1e05", "a03c9d8", "a91f3c2", "5d4e7aa", "b2c9910", "e0f8d61", "3a7c5b2", "9ce14f0"];
  const msgs = ["Add maker type", "Move fields", "Fix label", "Tests", "Docs", "Bump deps", "Rename maker field", "Lint", "Migrations", "Index", "Types", "Changelog"];
  // [start offset, duration] of each commit's summary; index 6 is the one that times out.
  // four at once: each item starts when one of the four before it finishes
  const plan: Array<[number, number]> = [
    [1100, 9800], [1150, 9200], [1200, 9400], [1250, 9600],
    [10950, 9900], [10400, 10400], [10650, 0], [10900, 10100],
    [20900, 10000], [20850, 9700], [21050, 10600], [30600, 10100],
  ];
  const order = plan.map((p, i) => [i, p[0]] as const).sort((a, b) => a[1] - b[1]);
  type Ev = { at: number; e: NewEntry };
  const evs: Ev[] = [];
  for (const [i] of order) {
    const [off, ms] = plan[i]!;
    const iter = `each_commit[${i}]`;
    const step = `${iter}.summarise`;
    evs.push({ at: t0 + off - 1, e: { type: "step_started", at: t0 + off - 1, step: iter, node: "each_commit", input: {}, key: `${j.run}/${iter}`, attempt: 1 } });
    evs.push({ at: t0 + off - 1, e: { type: "step_done", at: t0 + off - 1, step: iter, outputs: { item: commits[i]!, index: i }, port: "each", next: [step] } });
    const input = { commit: commits[i]!, message: msgs[i]!, diff: `r2://diffs/2342/${i + 1}/diff` };
    if (i === 6) {
      let at = t0 + off;
      for (let a = 1; a <= 3; a++) {
        evs.push({ at, e: { type: "step_started", at, step, node: "summarise", input, key: `${j.run}/${step}`, attempt: a } });
        at += 60 * S;
        const retryAt = a < 3 ? at + 4 * S * 2 ** (a - 1) : undefined;
        const then = retryAt !== undefined ? { retryAt } : { runFails: true as const };
        evs.push({ at, e: { type: "step_failed", at, step, attempt: a, message: "Timed out after 60 s", then } });
        if (retryAt !== undefined) at = retryAt;
      }
    } else {
      const at = t0 + off;
      evs.push({ at, e: { type: "step_started", at, step, node: "summarise", input, key: `${j.run}/${step}`, attempt: 1 } });
      evs.push({ at: at + ms, e: { type: "step_done", at: at + ms, step, outputs: { summary: `${msgs[i]}: ${ms > 10000 ? "a bigger change" : "small change"}.`, tokens: 300 + i * 17 }, port: "then", next: [] } });
    }
  }
  evs.sort((a, b) => a.at - b.at).forEach((x) => j.add(x.e));
  j.end(j.entries.at(-1)!.at, "failed", "each_commit[6].summarise: Timed out after 60 s");
  return { workflow: "Release notes", entries: j.entries };
}

function invoice(t0: number): MockRun {
  const j = new Journal(runId(t0));
  j.start(t0, graphs.invoice, { month: "2026-12" });
  j.step("schedule", t0, 20, {}, {}, ["fetch"]);
  j.started("fetch", t0 + 50, { url: "https://billing.example/invoices?month=2026-12" });
  j.add({ type: "step_failed", at: t0 + 2400, step: "fetch", attempt: 1, message: "HTTP 503 from billing.example", then: { retryAt: t0 + 3400 } });
  j.started("fetch", t0 + 3400, { url: "https://billing.example/invoices?month=2026-12" }, 2);
  j.add({ type: "step_failed", at: t0 + 5600, step: "fetch", attempt: 2, message: "HTTP 401: token expired", then: { runFails: true } });
  j.end(t0 + 5600, "failed", "fetch: HTTP 401: token expired");
  return { workflow: "Invoice totals", entries: j.entries };
}

function digest(t0: number): MockRun {
  const j = new Journal(runId(t0));
  j.start(t0, graphs.digest, { week: 49 });
  j.step("weekly", t0, 20, {}, {}, ["collect"]);
  j.step("collect", t0 + 40, 2300, { since: "7d" }, { posts: 41 }, ["render"]);
  j.started("render", t0 + 2400, { posts: 41, template: "digest-v2" });
  j.wait("render", t0 + 3100, { on: "job", job: "box_7f21", timeout: "6h" }, t0 + 6 * H);
  return { workflow: "Weekly digest", entries: j.entries };
}

function handoff(t0: number): MockRun {
  const j = new Journal(runId(t0));
  j.start(t0, graphs.handoff, { ask: "Build the release" });
  j.step("asked", t0, 30, {}, {}, ["plan"]);
  j.step("plan", t0 + 50, 14200, { ask: "Build the release" }, { steps: 4 }, ["solid"]);
  j.started("solid", t0 + 14300, { machine: "solid", steps: 4 });
  j.wait("solid", t0 + 14900, { on: "job", job: "job_solid_311", timeout: "12h" }, t0 + 12 * H);
  return { workflow: "Hand off to Solid", entries: j.entries };
}

/** Waits of days: an intro that took 3 days to come, then a week's delay it's in now. */
function onboard(t0: number): MockRun {
  const j = new Journal(runId(t0));
  j.start(t0, graphs.onboard, { member: "Ada", space: "aurelio" });
  j.step("joined", t0, 20, {}, { member: "Ada" }, ["welcome"]);
  j.step("welcome", t0 + 40, 900, { member: "Ada" }, { post: "post_8812" }, ["ask_intro"]);
  j.started("ask_intro", t0 + 1000, { to: "Ada", question: "Tell us about you" });
  j.wait("ask_intro", t0 + 1300, { on: "answer", match: { name: "answer", where: { to: "Ada" } }, timeout: "7d" }, t0 + 7 * D);
  const back = t0 + 3 * D + 2 * H + 17 * M;
  j.add({ type: "signal_received", at: back, signal: { id: "sig_ada_intro", name: "answer", payload: { to: "Ada", text: "Hi! I build data tools." } } });
  j.add({ type: "signal_taken", at: back, signalId: "sig_ada_intro", step: "ask_intro" });
  j.done("ask_intro", back + 50, { text: "Hi! I build data tools." }, ["make_profile"]);
  j.step("make_profile", back + 100, 420, { member: "Ada", bio: "Hi! I build data tools." }, { profile: "rec_ada" }, ["week_later"]);
  j.started("week_later", back + 600, { delay: "7d" });
  j.wait("week_later", back + 610, { on: "time", until: back + 7 * D }, back + 7 * D);
  return { workflow: "Onboard new member", entries: j.entries };
}

function moveCard(t0: number): MockRun {
  const j = new Journal(runId(t0));
  j.start(t0, graphs.moveCard, { pr: 2339 });
  j.step("merged", t0, 30, {}, { pr: 2339 }, ["find"]);
  j.step("find", t0 + 40, 310, { pr: 2339 }, { card: "PROJ-48" }, ["move"]);
  j.step("move", t0 + 400, 520, { card: "PROJ-48", to: "Done" }, { ok: true });
  j.end(t0 + 920, "done", undefined, { card: "PROJ-48" });
  return { workflow: "PR merged → move card", entries: j.entries };
}

/** The same workflow with its change held for the maker's yes (Spacesheep's approval mode): an approval card. */
function moveCardHeld(t0: number): MockRun {
  const j = new Journal(runId(t0));
  j.start(t0, graphs.moveCard, { pr: 2342 });
  j.step("merged", t0, 30, {}, { pr: 2342 }, ["find"]);
  j.step("find", t0 + 40, 290, { pr: 2342 }, { card: "PROJ-52" }, ["move"]);
  j.started("move", t0 + 380, { id: "PROJ-52", fields: { state: "Done" } });
  j.wait("move", t0 + 520, { on: "answer", match: { name: "answer", where: { key: `${j.run}/move`, to: "u_james" } }, timeout: "7d" }, t0 + 7 * D);
  return { workflow: "PR merged → move card", entries: j.entries };
}

function releaseNotesDone(t0: number): MockRun {
  const j = new Journal(runId(t0));
  j.start(t0, graphs.releaseNotes, { pr: 2331, title: "Faster boards" });
  j.step("pr_merged", t0, 30, {}, { pr: 2331 }, ["get_pr"]);
  j.step("get_pr", t0 + 50, 160, { pr: 2331 }, { commits: 3 }, ["list_commits"]);
  j.step("list_commits", t0 + 230, 500, { pr: 2331 }, { commits: 3 }, ["each_commit"]);
  j.step("each_commit", t0 + 760, 0, { items: 3, concurrency: 4 }, { count: 3 }, ["each_commit[0]", "each_commit[1]", "each_commit[2]"], "each");
  for (let i = 0; i < 3; i++) {
    j.step(`each_commit[${i}]`, t0 + 790 + i * 40, 0, {}, { item: `c${i}`, index: i }, [`each_commit[${i}].summarise`], "each");
    j.step(`each_commit[${i}].summarise`, t0 + 800 + i * 40, 8000 + i * 700, { commit: `c${i}` }, { summary: "ok" }, i === 2 ? ["join"] : []);
  }
  j.step("join", t0 + 10310, 10, {}, {}, ["draft"]);
  j.step("draft", t0 + 10330, 21000, { summaries: 3 }, { notes: "## Faster boards\n…" }, ["ask"]);
  j.started("ask", t0 + 31400, { to: "James", question: "Post these notes?" });
  j.wait("ask", t0 + 31500, { on: "answer", match: { name: "answer" }, timeout: "2d" }, t0 + 2 * D);
  j.add({ type: "signal_received", at: t0 + 14 * M, signal: { id: "sig_ok", name: "answer", payload: { ok: true } } });
  j.add({ type: "signal_taken", at: t0 + 14 * M, signalId: "sig_ok", step: "ask" });
  j.done("ask", t0 + 14 * M + 20, { ok: true }, ["post"]);
  j.step("post", t0 + 14 * M + 40, 700, { channel: "#releases" }, { post: "post_9001" });
  j.end(t0 + 14 * M + 740, "done");
  return { workflow: "Release notes", entries: j.entries };
}

function reminder(t0: number): MockRun {
  const j = new Journal(runId(t0));
  j.start(t0, graphs.reminder, {});
  j.step("daily", t0, 15, {}, {}, ["post"]);
  j.step("post", t0 + 30, 400 + (t0 % 300), { channel: "#general", text: "Stand-up in 15 minutes" }, { post: "post_x" });
  j.end(t0 + 500, "done");
  return { workflow: "Daily reminder", entries: j.entries };
}

function cancelledTriage(t0: number): MockRun {
  const j = new Journal(runId(t0));
  j.start(t0, graphs.triage, { issue: 811 });
  j.step("opened", t0, 20, {}, { issue: 811 }, ["classify"]);
  j.started("classify", t0 + 40, { title: "Spam: buy now" });
  j.end(t0 + 2000, "cancelled", "Cancelled by James: spam issue");
  return { workflow: "Triage new issue", entries: j.entries };
}

/** At a local time of day today (or `daysAgo` before). */
function at(now: number, hh: number, mm: number, ss = 0, daysAgo = 0): number {
  const d = new Date(now);
  d.setHours(hh, mm, ss, 0);
  let t = d.getTime() - daysAgo * D;
  if (t > now) t -= D;
  return t;
}

export function fixtureRuns(now: number, testdata?: string): MockRun[] {
  const runs: MockRun[] = [
    releaseNotes(at(now, 10, 42, 3)),
    invoice(at(now, 8, 31, 0)),
    digest(now - 2 * H - 4 * M),
    handoff(now - 3 * H - 11 * M),
    onboard(now - 3 * D - 2 * H - 17 * M - 1 * D),
    moveCard(at(now, 10, 40, 12)),
    moveCardHeld(now - 26 * M),
    releaseNotesDone(at(now, 9, 58, 0)),
    cancelledTriage(at(now, 9, 12, 0)),
  ];
  for (let d = 0; d < 20; d++) runs.push(reminder(at(now, 8, 0, 0, d)));
  for (let d = 1; d < 12; d++) runs.push(moveCard(at(now, 15, 10 + d, 0, d)));
  if (testdata) runs.push(...goldenRuns(testdata));
  return runs;
}

/** Journals the core's golden runner wrote: testdata/golden/*.jsonl, one entry a line (a {"format":1} header is skipped). */
export function goldenRuns(dir: string): MockRun[] {
  if (!existsSync(dir)) return [];
  const out: MockRun[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
    try {
      const entries = readFileSync(join(dir, f), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as JournalEntry)
        .filter((e) => typeof e.seq === "number" && typeof e.type === "string");
      if (entries[0]?.type === "run_started") out.push({ workflow: `golden: ${f.replace(/\.jsonl$/, "")}`, entries });
    } catch {
      // not a journal: skip it
    }
  }
  return out;
}
