//! A run as a buffer: the lines the window draws, made from the engine's run view and its journal. No GPUI here, so
//! every rule is a plain function with a test.
use buffaflow_core::json::Value;
use buffaflow_core::{RunView, StepView};
use std::collections::{BTreeMap, HashMap, HashSet};

/// A step's state, as the gutter shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Done,
    Failed,
    Running,
    Waiting,
    Cancelled,
    NotRun,
}

impl State {
    pub fn from_status(status: &str) -> State {
        match status.trim_start_matches("STEP_STATUS_").to_ascii_lowercase().as_str() {
            "done" | "skipped" => State::Done,
            "failed" => State::Failed,
            "running" => State::Running,
            "waiting" => State::Waiting,
            "cancelled" => State::Cancelled,
            _ => State::NotRun,
        }
    }
    pub fn glyph(self) -> &'static str {
        match self {
            State::Done => "✓",
            State::Failed => "✗",
            State::Running | State::Waiting => "◐",
            State::Cancelled => "–",
            State::NotRun => "·",
        }
    }
    pub fn word(self) -> &'static str {
        match self {
            State::Done => "done",
            State::Failed => "failed",
            State::Running => "running",
            State::Waiting => "waiting",
            State::Cancelled => "cancelled",
            State::NotRun => "not started",
        }
    }
}

/// One try of a step: when it started and ended, and how.
#[derive(Clone, Debug, PartialEq)]
pub struct Try {
    pub attempt: u64,
    pub start: f64,
    pub end: Option<f64>,
    pub failed: Option<String>,
}

/// A bar in the timeline column, in ms from the run's start.
#[derive(Clone, Debug, PartialEq)]
pub struct Span {
    pub from: f64,
    pub to: f64,
    pub state: State,
}

#[derive(Clone, Debug, PartialEq)]
pub enum LineKind {
    /// A node of the graph: numbered 1.. in the buffer's order.
    Step { num: usize, node: String, hint: Option<String>, kind: &'static str },
    /// Items of a For each that read the same, folded: `#1-6  6 items`.
    Items { node: String, from: usize, to: usize },
    /// One item of a For each, by itself (a failed one, or one opened).
    Item { node: String, index: usize, label: String },
    /// The failure under the line that failed.
    Diagnostic { text: String },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Line {
    pub kind: LineKind,
    pub depth: usize,
    pub state: State,
    pub label: String,
    pub state_text: String,
    pub spans: Vec<Span>,
    pub time: Option<f64>,
    /// The engine's step this line stands for, when it is one step (an item's, or a node outside a For each).
    pub step: Option<String>,
}

impl Line {
    pub fn selectable(&self) -> bool {
        !matches!(self.kind, LineKind::Diagnostic { .. })
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct JournalLine {
    pub seq: u64,
    pub at: f64,
    pub state: State,
    pub who: String,
    pub what: String,
    pub detail: String,
    /// The engine step it is about, if any.
    pub step: Option<String>,
}

/// What the detail pane shows for the selected line.
#[derive(Clone, Debug, PartialEq)]
pub struct Detail {
    pub title: String,
    pub subtitle: String,
    pub error: Option<String>,
    pub step: Option<String>,
    pub node: String,
    pub key: Option<String>,
    pub policy: Option<String>,
    pub input: Option<String>,
    pub output: String,
    pub tries: Vec<Try>,
    pub max_tries: Option<u64>,
    pub state: State,
    /// The step waits on a person's answer: what they can answer.
    pub answers: Vec<Choice>,
}

/// One answer a person can give a step that waits on one, and what it sends (the signal `answer`'s payload).
#[derive(Clone, Debug, PartialEq)]
pub struct Choice {
    pub label: String,
    pub payload: Value,
}

/// What a person can answer a waiting step with, as the web app offers them (packages/ui waiting.tsx's choicesFor),
/// each payload the wait's `where` plus the answer. A step asking about an unknown outcome: retry, skip or fail (as
/// {decision}). A node with `choices` (strings, or {label, value}): each as {choice}. Else Yes or No, as {answer}.
/// The web app also offers a node type's own outputs as choices; that needs the host's node types, not read here.
pub fn choices_for(step: &StepView, choices: Option<&Value>) -> Vec<Choice> {
    let Some(wait) = step.waiting_on.as_ref().filter(|w| w.on == "answer" && State::from_status(&step.status) == State::Waiting) else { return vec![] };
    let wheres = wait.matching.as_ref().and_then(|m| m.get("where")).and_then(|w| w.as_object()).cloned().unwrap_or_default();
    let with = |key: &str, v: Value| {
        let mut p = wheres.clone();
        p.insert(key.into(), v);
        Value::Object(p)
    };
    let cap = |s: &str| s.chars().next().map(|c| c.to_uppercase().collect::<String>() + &s[c.len_utf8()..]).unwrap_or_default();
    if wheres.get("step").and_then(|s| s.as_str()) == Some(step.step.as_str()) {
        return ["retry", "skip", "fail"].iter().map(|d| Choice { label: cap(d), payload: with("decision", (*d).into()) }).collect();
    }
    if let Some(list) = choices.and_then(|c| c.as_array()) {
        return list
            .iter()
            .filter_map(|c| match c {
                Value::String(s) => Some(Choice { label: cap(s), payload: with("choice", s.clone().into()) }),
                Value::Object(o) => {
                    let label = o.get("label")?.as_str()?.to_string();
                    let value = o.get("value").cloned().unwrap_or_else(|| label.clone().into());
                    Some(Choice { payload: with("choice", value), label })
                }
                _ => None,
            })
            .collect();
    }
    ["yes", "no"].iter().map(|a| Choice { label: cap(a), payload: with("answer", (*a).into()) }).collect()
}

#[derive(Clone, Debug)]
pub struct Buffer {
    pub run: String,
    pub workflow: String,
    pub status: String,
    pub started_at: f64,
    pub ended_at: Option<f64>,
    pub last_at: f64,
    pub lines: Vec<Line>,
    pub journal: Vec<JournalLine>,
    pub counts: Counts,
    steps: HashMap<String, StepView>,
    tries: HashMap<String, Vec<Try>>,
    inputs: HashMap<String, Value>,
    outputs: HashMap<String, Value>,
    keys: HashMap<String, String>,
    nodes: HashMap<String, Node>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Counts {
    pub done: usize,
    pub waiting: usize,
    pub failed: usize,
    pub not_run: usize,
}

#[derive(Clone, Debug)]
struct Node {
    id: String,
    kind: String,
    label: String,
    retry: Option<u64>,
    backoff: Option<String>,
    timeout: Option<String>,
    /// Its `choices` value, for a step that asks a person.
    choices: Option<Value>,
}

fn s(v: Option<&Value>) -> &str {
    v.and_then(|v| v.as_str()).unwrap_or("")
}

/// A short run id, as people say it: `r_ds8x7c` for `run_01M…DS8X7C`.
pub fn short_run(run: &str) -> String {
    let tail: String = run.chars().rev().take(6).collect::<Vec<_>>().into_iter().rev().collect();
    format!("r_{}", tail.to_ascii_lowercase())
}

/// `3m12s`, `2.2s`, `0.0s`.
pub fn duration(ms: f64) -> String {
    let ms = ms.max(0.0);
    if ms < 60_000.0 {
        return format!("{:.1}s", ms / 1000.0);
    }
    let total = (ms / 1000.0).round() as u64;
    let (h, m, s) = (total / 3600, total / 60 % 60, total % 60);
    if h > 0 {
        format!("{h}h{m:02}m")
    } else {
        format!("{m}m{s:02}s")
    }
}

/// `12:46:04.9`, UTC.
pub fn clock(ms: f64) -> String {
    let (_, _, _, h, mi, s, milli) = buffaflow::util::civil(ms);
    format!("{h:02}:{mi:02}:{s:02}.{}", milli / 100)
}

/// Compact JSON over lines, two spaces a level.
pub fn pretty(v: &Value) -> String {
    fn go(v: &Value, depth: usize, out: &mut String) {
        let pad = "  ".repeat(depth + 1);
        match v {
            Value::Array(a) if !a.is_empty() => {
                out.push_str("[\n");
                for (i, x) in a.iter().enumerate() {
                    out.push_str(&pad);
                    go(x, depth + 1, out);
                    out.push_str(if i + 1 < a.len() { ",\n" } else { "\n" });
                }
                out.push_str(&"  ".repeat(depth));
                out.push(']');
            }
            Value::Object(o) if !o.is_empty() => {
                out.push_str("{\n");
                let n = o.len();
                for (i, (k, x)) in o.iter().enumerate() {
                    out.push_str(&pad);
                    out.push_str(&buffaflow_core::to_json(&Value::String(k.clone())));
                    out.push_str(": ");
                    go(x, depth + 1, out);
                    out.push_str(if i + 1 < n { ",\n" } else { "\n" });
                }
                out.push_str(&"  ".repeat(depth));
                out.push('}');
            }
            _ => out.push_str(&buffaflow_core::to_json(v)),
        }
    }
    let mut out = String::new();
    go(v, 0, &mut out);
    out
}

/// `each_commit[6].summarise` → (`summarise`, Some(6)); `get_pr` → (`get_pr`, None); `each_commit[6]` → the For
/// each's own item step: (`each_commit`, Some(6)).
pub fn split_step(step: &str) -> (String, Option<usize>) {
    let mut index = None;
    let mut last = step;
    for part in step.split('.') {
        last = part;
        if let Some((_, rest)) = part.split_once('[') {
            index = rest.trim_end_matches(']').parse().ok();
        }
    }
    let node = last.split('[').next().unwrap_or(last).to_string();
    (node, index)
}

fn kind_word(node: &Node, trigger: bool) -> &'static str {
    match node.kind.as_str() {
        "flow.for_each" => "EACH",
        "flow.collect" => "COLLECT",
        "ask" => "ASK",
        k if k.starts_with("record.") => "RECORD",
        k if k.starts_with("flow.") => "FLOW",
        _ if trigger => "EVENT",
        _ => "ACTION",
    }
}

struct Wire {
    from: String,
    from_port: String,
    to: String,
    to_port: String,
}

impl Buffer {
    /// `journal` is the run's entries in order, as the engine wrote them.
    pub fn new(view: &RunView, journal: &[Value]) -> Buffer {
        let graph = &view.graph;
        let mut nodes = Vec::new();
        for n in graph.get("nodes").and_then(|n| n.as_array()).into_iter().flatten() {
            let retry = n.get("retry");
            nodes.push(Node {
                id: s(n.get("id")).to_string(),
                kind: s(n.get("type")).to_string(),
                label: Some(s(n.get("label"))).filter(|l| !l.is_empty()).unwrap_or(s(n.get("id"))).to_string(),
                retry: retry.and_then(|r| r.get("maxAttempts")).and_then(|m| m.as_u64()),
                backoff: retry.and_then(|r| r.get("initialInterval")).and_then(|m| m.as_str()).map(String::from),
                timeout: n.get("timeout").and_then(|t| t.as_str()).map(String::from),
                choices: n.get("values").and_then(|v| v.get("choices")).cloned(),
            });
        }
        let wires: Vec<Wire> = graph
            .get("wires")
            .and_then(|w| w.as_array())
            .into_iter()
            .flatten()
            .map(|w| Wire {
                from: s(w.get("from").and_then(|f| f.get("node"))).into(),
                from_port: s(w.get("from").and_then(|f| f.get("port"))).into(),
                to: s(w.get("to").and_then(|f| f.get("node"))).into(),
                to_port: s(w.get("to").and_then(|f| f.get("port"))).into(),
            })
            .collect();

        // What each For each holds: what its `each` port reaches, up to and with its Collect.
        let by_id: HashMap<String, Node> = nodes.iter().map(|n| (n.id.clone(), n.clone())).collect();
        let mut parent: HashMap<String, String> = HashMap::new();
        for f in nodes.iter().filter(|n| n.kind == "flow.for_each") {
            let mut todo: Vec<String> = wires.iter().filter(|w| w.from == f.id && w.from_port == "each").map(|w| w.to.clone()).collect();
            let mut seen = HashSet::new();
            while let Some(id) = todo.pop() {
                if !seen.insert(id.clone()) || id == f.id {
                    continue;
                }
                parent.entry(id.clone()).or_insert(f.id.clone());
                if by_id.get(&id).is_some_and(|n| n.kind == "flow.collect") {
                    continue;
                }
                todo.extend(wires.iter().filter(|w| w.from == id).map(|w| w.to.clone()));
            }
        }
        let depth_of = |id: &str| {
            let mut d = 0;
            let mut at = id.to_string();
            while let Some(p) = parent.get(&at) {
                d += 1;
                at = p.clone();
            }
            d
        };

        // The buffer's order: a topological walk, the graph's own order breaking ties; a For each's body comes right
        // after it.
        let mut indegree: HashMap<&str, usize> = nodes.iter().map(|n| (n.id.as_str(), 0)).collect();
        for w in &wires {
            if w.from != w.to {
                *indegree.entry(w.to.as_str()).or_default() += 1;
            }
        }
        let triggers: HashSet<String> = indegree.iter().filter(|(_, d)| **d == 0).map(|(k, _)| k.to_string()).collect();
        let mut order: Vec<String> = Vec::new();
        let mut placed: HashSet<String> = HashSet::new();
        let mut left = indegree.clone();
        while order.len() < nodes.len() {
            // Among the ready nodes, one inside the last For each placed first, then the graph's order.
            let ready: Vec<&Node> = nodes.iter().filter(|n| !placed.contains(&n.id) && left.get(n.id.as_str()).copied().unwrap_or(0) == 0).collect();
            let pick = if ready.is_empty() {
                nodes.iter().find(|n| !placed.contains(&n.id)).unwrap() // a cycle: take the next in the graph's order
            } else {
                let last_scope: Vec<String> = order.iter().rev().filter_map(|id| if by_id[id].kind == "flow.for_each" { Some(id.clone()) } else { parent.get(id).cloned() }).take(1).collect();
                ready.iter().find(|n| last_scope.first().is_some_and(|p| parent.get(&n.id) == Some(p))).copied().unwrap_or(ready[0])
            };
            placed.insert(pick.id.clone());
            order.push(pick.id.clone());
            for w in wires.iter().filter(|w| w.from == pick.id && w.from != w.to) {
                if let Some(d) = left.get_mut(w.to.as_str()) {
                    *d = d.saturating_sub(1);
                }
            }
        }

        // From the journal: each step's tries, last input, output, key; each For each's items.
        let mut tries: HashMap<String, Vec<Try>> = HashMap::new();
        let mut inputs = HashMap::new();
        let mut outputs = HashMap::new();
        let mut keys = HashMap::new();
        let mut item_labels: HashMap<String, Vec<String>> = HashMap::new();
        let mut journal_lines = Vec::new();
        for e in journal {
            let seq = e.get("seq").and_then(|v| v.as_u64()).unwrap_or(0);
            let at = e.get("at").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let step = s(e.get("step")).to_string();
            let ty = s(e.get("type"));
            let (node, index) = split_step(&step);
            let who = match index {
                Some(i) => format!("{node} #{}", i + 1),
                None => node.clone(),
            };
            let mut line = JournalLine { seq, at, state: State::NotRun, who, what: ty.replace('_', " "), detail: String::new(), step: Some(step.clone()).filter(|s| !s.is_empty()) };
            match ty {
                "run_started" => {
                    line.who = "run".into();
                    line.what = "started".into();
                    line.detail = s(e.get("workflow")).into();
                }
                "step_started" => {
                    let attempt = e.get("attempt").and_then(|a| a.as_u64()).unwrap_or(1);
                    tries.entry(step.clone()).or_default().push(Try { attempt, start: at, end: None, failed: None });
                    if let Some(i) = e.get("input") {
                        inputs.insert(step.clone(), i.clone());
                        if by_id.get(&node).is_some_and(|n| n.kind == "flow.for_each") && index.is_none() {
                            let labels = i
                                .get("items")
                                .and_then(|v| v.as_array())
                                .map(|a| a.iter().map(|x| x.as_str().map(String::from).unwrap_or_else(|| buffaflow_core::to_json(x))).collect())
                                .unwrap_or_default();
                            item_labels.insert(node.clone(), labels);
                        }
                    }
                    if let Some(k) = e.get("key").and_then(|k| k.as_str()) {
                        keys.insert(step.clone(), k.to_string());
                    }
                    line.state = State::Running;
                    line.what = if attempt > 1 { format!("try {attempt}") } else { "start".into() };
                }
                "step_done" => {
                    if let Some(t) = tries.get_mut(&step).and_then(|t| t.last_mut()) {
                        t.end = Some(at);
                    }
                    if let Some(o) = e.get("outputs") {
                        outputs.insert(step.clone(), o.clone());
                    }
                    line.state = State::Done;
                    line.what = "done".into();
                    if let Some(t) = tries.get(&step).and_then(|t| t.last()) {
                        line.detail = duration(at - t.start);
                    }
                }
                "step_failed" => {
                    let message = s(e.get("message")).to_string();
                    let attempt = e.get("attempt").and_then(|a| a.as_u64()).unwrap_or(1);
                    if let Some(t) = tries.get_mut(&step).and_then(|t| t.last_mut()) {
                        t.end = Some(at);
                        t.failed = Some(message.clone());
                    }
                    line.state = State::Failed;
                    line.what = format!("try {attempt}");
                    let then = e.get("then");
                    line.detail = if then.and_then(|t| t.get("runFails")).is_some() {
                        format!("{message} · no tries left")
                    } else if let Some(r) = then.and_then(|t| t.get("retryAt")).and_then(|r| r.as_f64()) {
                        format!("{message} · next try in {}", duration(r - at))
                    } else {
                        message
                    };
                }
                "step_waiting" => {
                    line.state = State::Waiting;
                    line.what = "waiting".into();
                }
                "step_cancelled" => {
                    if let Some(t) = tries.get_mut(&step).and_then(|t| t.last_mut()) {
                        t.end = Some(at);
                    }
                    line.state = State::Cancelled;
                    line.what = "cancelled".into();
                }
                "step_reset" => {
                    // A retry or reset starts the count of tries again; the journal keeps the old ones.
                    tries.remove(&step);
                    line.what = s(e.get("by")).to_string();
                    line.what = if line.what.is_empty() { "reset".into() } else { line.what.clone() };
                    line.detail = e.get("actor").and_then(|a| a.get("name")).and_then(|n| n.as_str()).map(|n| format!("by {n}")).unwrap_or_default();
                }
                "run_ended" => {
                    let status = s(e.get("status"));
                    line.who = "run".into();
                    line.what = status.into();
                    line.state = State::from_status(status);
                    line.detail = format!("after {}", duration(at - view.index.started_at));
                }
                _ => {}
            }
            journal_lines.push(line);
        }

        let steps: HashMap<String, StepView> = view.steps.iter().map(|s| (s.step.clone(), s.clone())).collect();
        let start = view.index.started_at;
        let last_at = journal_lines.last().map_or(view.index.updated_at, |l| l.at).max(view.index.ended_at.unwrap_or(0.0));
        let span_of = |st: &StepView| -> Vec<Span> {
            let Some(t) = tries.get(&st.step).filter(|t| !t.is_empty()) else {
                return match st.started_at {
                    Some(a) => vec![Span { from: a - start, to: st.ended_at.unwrap_or(last_at) - start, state: State::from_status(&st.status) }],
                    None => vec![],
                };
            };
            t.iter()
                .map(|t| Span {
                    from: t.start - start,
                    to: t.end.unwrap_or(last_at) - start,
                    state: if t.failed.is_some() {
                        State::Failed
                    } else if t.end.is_none() {
                        State::from_status(&st.status)
                    } else {
                        State::Done
                    },
                })
                .collect()
        };

        let mut lines = Vec::new();
        let mut counts = Counts::default();
        let mut num = 0;
        for id in &order {
            let n = &by_id[id];
            num += 1;
            let depth = depth_of(id);
            let hint = {
                let from: Vec<String> = wires.iter().filter(|w| w.to == *id && w.to_port == "run" && w.from_port != "then").map(|w| w.from_port.clone()).collect();
                Some(from.join(", ")).filter(|h| !h.is_empty())
            };
            let kind = kind_word(n, triggers.contains(id));
            let inside = parent.get(id).cloned();
            match inside {
                None => {
                    // A node that runs once: its step has its own name.
                    let st = steps.get(id);
                    let state = st.map_or(State::NotRun, |s| State::from_status(&s.status));
                    let (state, state_text) = match (n.kind.as_str(), st.and_then(|s| s.items)) {
                        ("flow.for_each", Some(total)) => {
                            let body: Vec<&Node> = nodes.iter().filter(|b| parent.get(&b.id) == Some(id) && b.kind != "flow.collect").collect();
                            let done = (0..total).filter(|i| body.iter().all(|b| steps.get(&format!("{id}[{i}].{}", b.id)).is_some_and(|s| State::from_status(&s.status) == State::Done))).count();
                            let failed = (0..total).any(|i| body.iter().any(|b| steps.get(&format!("{id}[{i}].{}", b.id)).is_some_and(|s| State::from_status(&s.status) == State::Failed)));
                            let st = if done == total {
                                State::Done
                            } else if failed {
                                State::Waiting
                            } else {
                                state
                            };
                            (st, format!("{} · {done} of {total}", if failed { "held" } else { st.word() }))
                        }
                        _ => (state, state.word().to_string()),
                    };
                    tally(&mut counts, state);
                    lines.push(Line {
                        kind: LineKind::Step { num, node: id.clone(), hint, kind },
                        depth,
                        state,
                        label: n.label.clone(),
                        state_text,
                        spans: st.map(&span_of).unwrap_or_default(),
                        time: st.and_then(|s| s.started_at.map(|a| s.ended_at.unwrap_or(last_at) - a)),
                        step: Some(id.clone()),
                    });
                }
                Some(f) => {
                    // A node inside a For each: one step per item, `each_commit[6].summarise`.
                    let total = steps.get(&f).and_then(|s| s.items).unwrap_or(0);
                    let per: Vec<(usize, Option<&StepView>)> = (0..total).map(|i| (i, steps.get(&format!("{f}[{i}].{id}")))).collect();
                    let states: Vec<State> = per.iter().map(|(_, s)| s.map_or(State::NotRun, |s| State::from_status(&s.status))).collect();
                    let c = |st: State| states.iter().filter(|s| **s == st).count();
                    let state = if c(State::Failed) > 0 {
                        State::Failed
                    } else if total > 0 && c(State::Done) == total {
                        State::Done
                    } else if c(State::Running) + c(State::Waiting) > 0 {
                        State::Running
                    } else if c(State::Done) > 0 {
                        State::Waiting
                    } else {
                        State::NotRun
                    };
                    let mut parts = vec![];
                    if c(State::Done) > 0 {
                        parts.push(format!("{}✓", c(State::Done)));
                    }
                    if c(State::Failed) > 0 {
                        parts.push(format!("{}✗", c(State::Failed)));
                    }
                    if c(State::Cancelled) > 0 {
                        parts.push(format!("{}–", c(State::Cancelled)));
                    }
                    let state_text = if parts.is_empty() { State::NotRun.word().into() } else { parts.join(" · ") };
                    let ran: Vec<&StepView> = per.iter().filter_map(|(_, s)| *s).collect();
                    let from = ran.iter().filter_map(|s| s.started_at).fold(f64::INFINITY, f64::min);
                    let to = ran.iter().map(|s| s.ended_at.unwrap_or(last_at)).fold(f64::NEG_INFINITY, f64::max);
                    let mut spans = vec![];
                    if from.is_finite() {
                        // The whole span, done; failed tries drawn over it.
                        spans.push(Span { from: from - start, to: to - start, state: State::Done });
                        for s in ran.iter().filter(|s| State::from_status(&s.status) == State::Failed) {
                            spans.extend(span_of(s).into_iter().filter(|sp| sp.state == State::Failed));
                        }
                    }
                    tally(&mut counts, state);
                    lines.push(Line {
                        kind: LineKind::Step { num, node: id.clone(), hint, kind },
                        depth,
                        state,
                        label: n.label.clone(),
                        state_text,
                        spans,
                        time: from.is_finite().then_some(to - from),
                        step: None,
                    });
                    // Its items, folded into runs that read the same; a failed one by itself, with its diagnostic.
                    // A Collect's items stay folded into its line; so do items that all read the same.
                    if n.kind == "flow.collect" || (states.iter().all(|s| *s == states[0]) && states.first() != Some(&State::Failed)) {
                        continue;
                    }
                    let labels = item_labels.get(&f).cloned().unwrap_or_default();
                    let mut i = 0;
                    while i < total {
                        let st = states[i];
                        if st == State::Failed {
                            let step = format!("{f}[{i}].{id}");
                            let sv = steps.get(&step);
                            let t = tries.get(&step).cloned().unwrap_or_default();
                            lines.push(Line {
                                kind: LineKind::Item { node: id.clone(), index: i, label: labels.get(i).cloned().unwrap_or_default() },
                                depth: depth + 1,
                                state: st,
                                label: format!("#{} {}", i + 1, labels.get(i).cloned().unwrap_or_default()),
                                state_text: format!("failed · {}/{}", t.len(), n.retry.unwrap_or(t.len() as u64)),
                                spans: sv.map(&span_of).unwrap_or_default(),
                                time: sv.and_then(|s| s.started_at.map(|a| s.ended_at.unwrap_or(last_at) - a)),
                                step: Some(step.clone()),
                            });
                            let err = sv.and_then(|s| s.error.clone()).unwrap_or_else(|| "failed".into());
                            lines.push(Line {
                                kind: LineKind::Diagnostic { text: format!("{err}, {} tries · item {} of {total}", t.len(), i + 1) },
                                depth: depth + 1,
                                state: State::Failed,
                                label: String::new(),
                                state_text: String::new(),
                                spans: vec![],
                                time: None,
                                step: Some(step),
                            });
                            i += 1;
                            continue;
                        }
                        let mut j = i;
                        while j + 1 < total && states[j + 1] == st {
                            j += 1;
                        }
                        let ran: Vec<&StepView> = (i..=j).filter_map(|k| per[k].1).collect();
                        let a = ran.iter().filter_map(|s| s.started_at).fold(f64::INFINITY, f64::min);
                        let b = ran.iter().map(|s| s.ended_at.unwrap_or(last_at)).fold(f64::NEG_INFINITY, f64::max);
                        lines.push(Line {
                            kind: LineKind::Items { node: id.clone(), from: i, to: j },
                            depth: depth + 1,
                            state: st,
                            label: if i == j { format!("#{} {}", i + 1, labels.get(i).cloned().unwrap_or_default()) } else { format!("#{}-{}", i + 1, j + 1) },
                            state_text: st.word().into(),
                            spans: if a.is_finite() { vec![Span { from: a - start, to: b - start, state: st }] } else { vec![] },
                            time: a.is_finite().then_some(b - a),
                            step: (i == j).then(|| format!("{f}[{i}].{id}")),
                        });
                        i = j + 1;
                    }
                }
            }
        }

        Buffer {
            run: view.index.run.clone(),
            workflow: view.index.workflow.clone(),
            status: view.index.status.clone(),
            started_at: start,
            ended_at: view.index.ended_at,
            last_at,
            lines,
            journal: journal_lines,
            counts,
            steps,
            tries,
            inputs,
            outputs,
            keys,
            nodes: by_id,
        }
    }

    pub fn failed(&self) -> bool {
        self.status.eq_ignore_ascii_case("failed")
    }

    /// The run's length so far: to its end, or to its last entry.
    pub fn elapsed(&self) -> f64 {
        self.ended_at.unwrap_or(self.last_at) - self.started_at
    }

    /// The first failed line that is one step: where the cursor starts.
    pub fn first_failure(&self) -> Option<usize> {
        self.lines.iter().position(|l| l.state == State::Failed && l.step.is_some() && l.selectable())
    }

    /// The first line that waits on a person's answer: where the cursor starts when nothing failed.
    pub fn first_ask(&self) -> Option<usize> {
        self.lines.iter().position(|l| l.state == State::Waiting && l.step.is_some() && !self.detail(l).answers.is_empty())
    }

    /// For a line: the label of the For each it is inside, and how many items that has.
    fn scope_of(&self, node: &str) -> Option<(String, usize)> {
        let f = self.steps.keys().find_map(|k| {
            let (n, i) = split_step(k);
            (n == node && i.is_some() && k.contains('.')).then(|| k.split('[').next().unwrap_or("").to_string())
        })?;
        let total = self.steps.get(&f).and_then(|s| s.items).unwrap_or(0);
        Some((self.nodes.get(&f).map_or(f.clone(), |n| n.label.clone()), total))
    }

    pub fn detail(&self, line: &Line) -> Detail {
        let node_id = match &line.kind {
            LineKind::Step { node, .. } | LineKind::Items { node, .. } | LineKind::Item { node, .. } => node.clone(),
            LineKind::Diagnostic { .. } => line.step.as_deref().map(|s| split_step(s).0).unwrap_or_default(),
        };
        let node = self.nodes.get(&node_id);
        let label = node.map_or(node_id.clone(), |n| n.label.clone());
        let num = self.lines.iter().find_map(|l| match &l.kind {
            LineKind::Step { num, node, kind, .. } if *node == node_id => Some((*num, *kind)),
            _ => None,
        });
        let mut subtitle = vec![num.map_or("STEP".to_string(), |n| n.1.to_string()), num.map_or(String::new(), |n| format!("step {}", n.0))];
        let scope = self.scope_of(&node_id);
        if let Some((f, _)) = &scope {
            subtitle.push(format!("inside {f}"));
        }
        let mut title = label.clone();
        if let (Some(step), Some((_, total))) = (&line.step, &scope) {
            if let (_, Some(i)) = split_step(step) {
                title = format!("{label} · item {} of {total}", i + 1);
            }
        }
        let step = line.step.clone();
        let sv = step.as_ref().and_then(|s| self.steps.get(s));
        let tries = step.as_ref().and_then(|s| self.tries.get(s)).cloned().unwrap_or_default();
        let error = sv.and_then(|s| s.error.clone()).map(|e| if tries.len() > 1 { format!("{e}, {} tries", tries.len()) } else { e });
        let mut policy = vec![];
        if let Some(n) = node {
            if let Some(r) = n.retry {
                policy.push(format!("retry {r}"));
            }
            if let Some(b) = &n.backoff {
                policy.push(format!("backoff {b}"));
            }
            if let Some(t) = &n.timeout {
                policy.push(format!("timeout {t}"));
            }
        }
        let output = match step.as_ref().and_then(|s| self.outputs.get(s)) {
            Some(o) => pretty(o),
            None if line.state == State::Failed => "none · every try failed".into(),
            None => "none".into(),
        };
        Detail {
            title,
            subtitle: subtitle.into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" · "),
            error,
            node: node_id,
            key: step.as_ref().and_then(|s| self.keys.get(s)).map(|k| {
                let (run, rest) = k.split_once('/').unwrap_or(("", k));
                format!("{}/{rest}", short_run(run).trim_start_matches("r_"))
            }),
            policy: Some(policy.join(" · ")).filter(|p| !p.is_empty()),
            input: step.as_ref().and_then(|s| self.inputs.get(s)).map(pretty),
            output,
            max_tries: node.and_then(|n| n.retry),
            tries,
            state: line.state,
            answers: sv.map(|s| choices_for(s, node.and_then(|n| n.choices.as_ref()))).unwrap_or_default(),
            step,
        }
    }

    /// The journal lines that belong to a line: its step, or every item step of its node.
    pub fn belongs(&self, j: &JournalLine, line: &Line) -> bool {
        let Some(step) = &j.step else { return false };
        match (&line.step, &line.kind) {
            (Some(s), _) => step == s,
            (None, LineKind::Step { node, .. }) => split_step(step).0 == *node,
            _ => false,
        }
    }
}

fn tally(c: &mut Counts, s: State) {
    match s {
        State::Done => c.done += 1,
        State::Failed => c.failed += 1,
        State::Running | State::Waiting => c.waiting += 1,
        State::Cancelled | State::NotRun => c.not_run += 1,
    }
}

/// Runs in the sidebar, newest first.
#[derive(Clone, Debug, PartialEq)]
pub struct RunRow {
    pub run: String,
    pub workflow: String,
    pub state: State,
    pub took: Option<f64>,
}

pub fn group_by_workflow(rows: &[RunRow]) -> BTreeMap<String, Vec<RunRow>> {
    let mut out: BTreeMap<String, Vec<RunRow>> = BTreeMap::new();
    for r in rows {
        out.entry(r.workflow.clone()).or_default().push(r.clone());
    }
    out
}

/// The whole run as Markdown, to paste into a coding agent: what it is, what failed (each error in full, with its
/// input and tries), every step, the journal as the window shows it, then the run's input, the journal's entries
/// exactly as the engine wrote them, and the graph. `host` names where it ran ("Spacesheep (https://…)").
pub fn for_agent(view: &RunView, journal: &[Value], host: Option<&str>) -> String {
    let b = Buffer::new(view, journal);
    let mut out = String::new();
    let end = if b.failed() {
        "failed"
    } else if b.ended_at.is_some() {
        "ended"
    } else {
        "running"
    };
    out.push_str(&format!("# Buffaflow run {} of `{}`: {}\n\n", short_run(&b.run), b.workflow, b.status.to_ascii_uppercase()));
    out.push_str(&format!("- Run: `{}`\n- Workflow: `{}`\n", b.run, b.workflow));
    if let Some(h) = host {
        out.push_str(&format!("- Host: {h}\n"));
    }
    out.push_str(&format!("- Started: {} UTC, {end} after {}\n", date_time(b.started_at), duration(b.elapsed())));
    let c = b.counts;
    out.push_str(&format!("- Steps: {} done, {} failed, {} waiting or running, {} not run\n", c.done, c.failed, c.waiting, c.not_run));

    // Every failed step (folded For each items too), in the order they started.
    let mut failed: Vec<&StepView> = b.steps.values().filter(|s| State::from_status(&s.status) == State::Failed).collect();
    failed.sort_by(|x, y| x.started_at.partial_cmp(&y.started_at).unwrap_or(std::cmp::Ordering::Equal).then(x.step.cmp(&y.step)));
    if !failed.is_empty() {
        out.push_str("\n## What failed\n");
        for s in failed {
            let (node, index) = split_step(&s.step);
            let line = Line {
                kind: LineKind::Item { node, index: index.unwrap_or(0), label: String::new() },
                depth: 0,
                state: State::Failed,
                label: String::new(),
                state_text: String::new(),
                spans: vec![],
                time: None,
                step: Some(s.step.clone()),
            };
            let d = b.detail(&line);
            out.push_str(&format!("\n### {} (step `{}`, {})\n\n", d.title, s.step, d.subtitle));
            for t in &d.tries {
                let took = t.end.map(|e| format!(" after {}", duration(e - t.start))).unwrap_or_default();
                let of = d.max_tries.map(|m| format!(" of {m}")).unwrap_or_default();
                match &t.failed {
                    Some(m) => out.push_str(&format!("- Try {}{of}, {}: failed{took}: {m}\n", t.attempt, clock(t.start))),
                    None => out.push_str(&format!("- Try {}{of}, {}: {}\n", t.attempt, clock(t.start), if t.end.is_some() { "done" } else { "running" })),
                }
            }
            if d.tries.is_empty() {
                if let Some(e) = &d.error {
                    out.push_str(&format!("- Error: {e}\n"));
                }
            }
            if let Some(p) = &d.policy {
                out.push_str(&format!("- Policy: {p}\n"));
            }
            if let Some(k) = &d.key {
                out.push_str(&format!("- Idempotency key: `{k}`\n"));
            }
            if let Some(i) = &d.input {
                out.push_str(&format!("\nInput:\n\n{}", fence("json", i)));
            }
        }
    }

    out.push_str("\n## Steps\n\n| # | Step | Kind | State | Time |\n|---|---|---|---|---|\n");
    for l in &b.lines {
        let (num, kind) = match &l.kind {
            LineKind::Step { num, kind, .. } => (num.to_string(), kind.to_ascii_lowercase()),
            LineKind::Items { .. } | LineKind::Item { .. } => (String::new(), "item".into()),
            LineKind::Diagnostic { .. } => continue,
        };
        let label = format!("{}{}", "\u{2003}".repeat(l.depth), l.label).replace('|', "\\|");
        let time = l.time.map(duration).unwrap_or_else(|| "-".into());
        out.push_str(&format!("| {num} | {label} | {kind} | {} | {time} |\n", l.state_text));
    }

    out.push_str("\n## Journal\n\n");
    let who = b.journal.iter().map(|j| j.who.chars().count()).max().unwrap_or(0);
    let what = b.journal.iter().map(|j| j.what.chars().count()).max().unwrap_or(0);
    let rows: Vec<String> = b
        .journal
        .iter()
        .map(|j| format!("{:>3}  {}  {:who$}  {:what$}  {}", j.seq, clock(j.at), j.who, j.what, j.detail).trim_end().to_string())
        .collect();
    out.push_str(&fence("", &rows.join("\n")));

    if !matches!(view.input, Value::Null) {
        out.push_str(&format!("\n## Run input\n\n{}", fence("json", &pretty(&view.input))));
    }
    let raw: Vec<String> = journal.iter().map(buffaflow_core::to_json).collect();
    out.push_str(&format!("\n## Journal entries, as the engine wrote them\n\n{}", fence("jsonl", &raw.join("\n"))));
    out.push_str(&format!("\n## Workflow graph\n\n{}", fence("json", &pretty(&view.graph))));
    out
}

/// `2026-12-14 07:47:30.6`, UTC.
fn date_time(ms: f64) -> String {
    let (y, mo, d, ..) = buffaflow::util::civil(ms);
    format!("{y}-{mo:02}-{d:02} {}", clock(ms))
}

/// A fenced code block whose fence is longer than any run of backticks inside it, so the body can't close it.
fn fence(lang: &str, body: &str) -> String {
    let mut longest = 0;
    let mut run = 0;
    for ch in body.chars() {
        run = if ch == '`' { run + 1 } else { 0 };
        longest = longest.max(run);
    }
    let f = "`".repeat(longest.max(2) + 1);
    format!("{f}{lang}\n{body}\n{f}\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use buffaflow_core::{parse_js, RunIndexRow};

    fn step(step: &str, node: &str, status: &str, a: Option<f64>, b: Option<f64>) -> StepView {
        StepView { step: step.into(), node: node.into(), status: status.into(), attempts: 1, started_at: a, ended_at: b, ..Default::default() }
    }

    /// A trigger, a For each of 4 over Work then Join, then Post. Item 2's Work fails after 2 tries.
    fn fixture() -> (RunView, Vec<Value>) {
        let graph = parse_js(
            r#"{"nodes":[{"id":"go","type":"trigger","label":"Go"},{"id":"each","type":"flow.for_each","label":"For each"},
            {"id":"work","type":"model","label":"Work","retry":{"maxAttempts":2,"initialInterval":"1s"}},
            {"id":"join","type":"flow.collect","label":"Join"},{"id":"post","type":"post","label":"Post"}],
            "wires":[{"from":{"node":"go","port":"then"},"to":{"node":"each","port":"run"}},
            {"from":{"node":"each","port":"each"},"to":{"node":"work","port":"run"}},
            {"from":{"node":"work","port":"then"},"to":{"node":"join","port":"run"}},
            {"from":{"node":"each","port":"done"},"to":{"node":"post","port":"run"}},
            {"from":{"node":"join","port":"list"},"to":{"node":"post","port":"values"}}]}"#,
        )
        .unwrap();
        let mut each = step("each", "each", "STEP_STATUS_CANCELLED", Some(1.0), None);
        each.items = Some(4);
        let mut failed = step("each[2].work", "work", "STEP_STATUS_FAILED", Some(3.0), Some(9.0));
        failed.error = Some("Timed out after 60 s".into());
        let steps = vec![
            step("go", "go", "STEP_STATUS_DONE", Some(0.0), Some(1.0)),
            each,
            step("each[0].work", "work", "STEP_STATUS_DONE", Some(1.0), Some(3.0)),
            step("each[1].work", "work", "STEP_STATUS_DONE", Some(1.0), Some(3.0)),
            failed,
            step("each[3].work", "work", "STEP_STATUS_DONE", Some(3.0), Some(5.0)),
            step("each[0].join", "join", "STEP_STATUS_DONE", Some(3.0), Some(3.0)),
            step("post", "post", "STEP_STATUS_NOT_RUN", None, None),
        ];
        let journal = [
            r#"{"seq":1,"at":0,"type":"run_started","workflow":"w"}"#,
            r#"{"seq":2,"at":1,"type":"step_started","step":"each","input":{"items":["a","b","c","d"]}}"#,
            r#"{"seq":3,"at":3,"type":"step_started","step":"each[2].work","attempt":1,"input":{"x":"c"},"key":"run_01ABCDEF/each[2].work"}"#,
            r#"{"seq":4,"at":5,"type":"step_failed","step":"each[2].work","attempt":1,"message":"Timed out after 60 s","then":{"retryAt":6}}"#,
            r#"{"seq":5,"at":6,"type":"step_started","step":"each[2].work","attempt":2,"input":{"x":"c"}}"#,
            r#"{"seq":6,"at":9,"type":"step_failed","step":"each[2].work","attempt":2,"message":"Timed out after 60 s","then":{"runFails":true}}"#,
            r#"{"seq":7,"at":9,"type":"run_ended","status":"failed"}"#,
        ]
        .iter()
        .map(|l| parse_js(l).unwrap())
        .collect();
        let index = RunIndexRow { run: "run_01ABCDEF".into(), workflow: "w".into(), status: "failed".into(), started_at: 0.0, ended_at: Some(9.0), ..Default::default() };
        (RunView { index, graph, input: Value::Null, steps, outputs: None, last_seq: 7 }, journal)
    }

    #[test]
    fn copy_for_agent_has_each_failure_in_full_every_step_and_the_raw_journal() {
        let (view, journal) = fixture();
        let md = for_agent(&view, &journal, Some("This Mac (/tmp/proj)"));
        assert!(md.starts_with("# Buffaflow run r_abcdef of `w`: FAILED\n"), "{md}");
        assert!(md.contains("- Run: `run_01ABCDEF`\n- Workflow: `w`\n- Host: This Mac (/tmp/proj)\n"), "{md}");
        assert!(md.contains("- Started: 1970-01-01 00:00:00.0 UTC, failed after 0.0s\n"), "{md}");
        // The folded item that failed gets its own section, both tries with their errors, and its input.
        assert!(md.contains("### Work · item 3 of 4 (step `each[2].work`, ACTION · step 3 · inside For each)\n"), "{md}");
        assert!(md.contains("- Try 1 of 2, 00:00:00.0: failed after 0.0s: Timed out after 60 s\n- Try 2 of 2, 00:00:00.0: failed after 0.0s: Timed out after 60 s\n"), "{md}");
        assert!(md.contains("- Policy: retry 2 · backoff 1s\n- Idempotency key: `abcdef/each[2].work`\n\nInput:\n\n```json\n{\n  \"x\": \"c\"\n}\n```\n"), "{md}");
        // Every step of the buffer, numbered, with no diagnostic rows.
        assert!(md.contains("| 1 | Go | event | done | 0.0s |\n"), "{md}");
        assert!(md.contains("| 5 | Post | action | not started | - |\n"), "{md}");
        // The journal as the window shows it, error lines whole, then every entry exactly as written.
        assert!(md.contains("Timed out after 60 s · no tries left\n"), "{md}");
        assert!(md.contains("```jsonl\n{\"seq\":1,"), "{md}");
        assert!(md.contains(r#"{"seq":7,"at":9,"type":"run_ended","status":"failed"}"#), "{md}");
        assert!(md.contains("## Workflow graph\n\n```json\n{\n  \"nodes\": ["), "{md}");
        // No run input: no section for it.
        assert!(!md.contains("## Run input"), "{md}");
    }

    #[test]
    fn a_fence_is_longer_than_any_backticks_inside_it() {
        assert_eq!(fence("json", "{}"), "```json\n{}\n```\n");
        assert_eq!(fence("", "a ```` b"), "`````\na ```` b\n`````\n");
    }

    #[test]
    fn a_run_reads_in_graph_order_with_its_body_indented() {
        let (view, journal) = fixture();
        let b = Buffer::new(&view, &journal);
        let steps: Vec<(usize, &str, usize)> = b
            .lines
            .iter()
            .filter_map(|l| match &l.kind {
                LineKind::Step { num, node, .. } => Some((*num, node.as_str(), l.depth)),
                _ => None,
            })
            .collect();
        assert_eq!(steps, vec![(1, "go", 0), (2, "each", 0), (3, "work", 1), (4, "join", 1), (5, "post", 0)]);
    }

    #[test]
    fn items_fold_around_the_failed_one_and_its_diagnostic() {
        let (view, journal) = fixture();
        let b = Buffer::new(&view, &journal);
        let labels: Vec<&str> = b.lines.iter().map(|l| l.label.as_str()).collect();
        assert_eq!(labels, vec!["Go", "For each", "Work", "#1-2", "#3 c", "", "#4 d", "Join", "Post"]);
        let work = &b.lines[2];
        assert_eq!((work.state, work.state_text.as_str()), (State::Failed, "3✓ · 1✗"));
        let item = &b.lines[4];
        assert_eq!(item.state_text, "failed · 2/2");
        assert_eq!(item.spans.iter().map(|s| (s.from, s.to)).collect::<Vec<_>>(), vec![(3.0, 5.0), (6.0, 9.0)]);
        assert!(matches!(&b.lines[5].kind, LineKind::Diagnostic { text } if text == "Timed out after 60 s, 2 tries · item 3 of 4"));
        assert_eq!(b.first_failure(), Some(4));
        assert_eq!(b.lines[1].state_text, "held · 3 of 4");
        assert_eq!(b.lines[8].kind, LineKind::Step { num: 5, node: "post".into(), hint: Some("done".into()), kind: "ACTION" });
    }

    #[test]
    fn the_detail_of_a_failed_item() {
        let (view, journal) = fixture();
        let b = Buffer::new(&view, &journal);
        let d = b.detail(&b.lines[4]);
        assert_eq!(d.title, "Work · item 3 of 4");
        assert_eq!(d.subtitle, "ACTION · step 3 · inside For each");
        assert_eq!(d.error.as_deref(), Some("Timed out after 60 s, 2 tries"));
        assert_eq!(d.key.as_deref(), Some("abcdef/each[2].work"));
        assert_eq!(d.policy.as_deref(), Some("retry 2 · backoff 1s"));
        assert_eq!(d.input.as_deref(), Some("{\n  \"x\": \"c\"\n}"));
        assert_eq!(d.output, "none · every try failed");
        assert_eq!(d.tries.len(), 2);
        let mine: Vec<u64> = b.journal.iter().filter(|j| b.belongs(j, &b.lines[4])).map(|j| j.seq).collect();
        assert_eq!(mine, vec![3, 4, 5, 6]);
        assert_eq!(b.journal[3].detail, "Timed out after 60 s · next try in 0.0s");
    }

    /// A step waiting on a person: the answers it can take, each with the wait's `where` (waiting.tsx's choicesFor).
    #[test]
    fn what_a_waiting_step_can_be_answered_with() {
        let waiting = |step: &str, on: &str, wheres: &str| {
            let wait = parse_js(&format!(r#"{{"on":"{on}","match":{{"name":"answer","where":{wheres}}}}}"#)).unwrap();
            StepView { step: step.into(), node: "ask".into(), status: "waiting".into(), waiting_on: Some(buffaflow_core::json::from_value(wait).unwrap()), ..Default::default() }
        };
        let said = |c: Vec<Choice>| c.iter().map(|c| format!("{} {}", c.label, buffaflow_core::to_json(&c.payload))).collect::<Vec<_>>();
        let ask = waiting("ask", "answer", r#"{"ask":"deploy-run_1"}"#);
        // The node's choices: strings, or {label, value}.
        assert_eq!(
            said(choices_for(&ask, Some(&parse_js(r#"["approve","reject"]"#).unwrap()))),
            [r#"Approve {"ask":"deploy-run_1","choice":"approve"}"#, r#"Reject {"ask":"deploy-run_1","choice":"reject"}"#]
        );
        assert_eq!(
            said(choices_for(&ask, Some(&parse_js(r#"[{"label":"Ship it","value":1},{"label":"Hold"},3]"#).unwrap()))),
            [r#"Ship it {"ask":"deploy-run_1","choice":1}"#, r#"Hold {"ask":"deploy-run_1","choice":"Hold"}"#]
        );
        // None: yes or no.
        assert_eq!(said(choices_for(&ask, None)), [r#"Yes {"ask":"deploy-run_1","answer":"yes"}"#, r#"No {"ask":"deploy-run_1","answer":"no"}"#]);
        // A step asking what to do about an unknown outcome.
        let unsure = waiting("charge", "answer", r#"{"step":"charge"}"#);
        assert_eq!(said(choices_for(&unsure, Some(&parse_js(r#"["a"]"#).unwrap())))[0], r#"Retry {"step":"charge","decision":"retry"}"#);
        // Waiting on something else, or not waiting: nothing to answer.
        assert!(choices_for(&waiting("ask", "event", "{}"), None).is_empty());
        assert!(choices_for(&StepView { status: "done".into(), ..ask.clone() }, None).is_empty());

        // In the detail pane, from a run view's step and its node's values.
        let (mut view, journal) = fixture();
        view.graph["nodes"][4]["values"] = parse_js(r#"{"choices":["approve","reject"]}"#).unwrap();
        let post = view.steps.iter_mut().find(|s| s.step == "post").unwrap();
        *post = StepView { step: "post".into(), node: "post".into(), ..ask.clone() };
        let b = Buffer::new(&view, &journal);
        let at = b.lines.iter().position(|l| l.step.as_deref() == Some("post")).unwrap();
        assert_eq!(said(b.detail(&b.lines[at]).answers).len(), 2);
        assert_eq!(b.first_ask(), Some(at));
    }

    #[test]
    fn small_words() {
        assert_eq!(short_run("run_01M99ZJ7NX422ENDRV51DS8X7C"), "r_ds8x7c");
        assert_eq!(duration(192_000.0), "3m12s");
        assert_eq!(duration(2_200.0), "2.2s");
        assert_eq!(split_step("each_commit[6].summarise"), ("summarise".into(), Some(6)));
        assert_eq!(split_step("each_commit[6]"), ("each_commit".into(), Some(6)));
        assert_eq!(split_step("get_pr"), ("get_pr".into(), None));
    }

    #[test]
    fn a_retry_counts_tries_afresh() {
        let (view, mut journal) = fixture();
        journal.insert(6, parse_js(r#"{"seq":7,"at":10,"type":"step_reset","step":"each[2].work","by":"retry","actor":{"name":"ana"}}"#).unwrap());
        journal.insert(7, parse_js(r#"{"seq":8,"at":11,"type":"step_started","step":"each[2].work","attempt":3,"input":{"x":"c"}}"#).unwrap());
        journal.insert(8, parse_js(r#"{"seq":9,"at":12,"type":"step_failed","step":"each[2].work","attempt":3,"message":"Timed out after 60 s","then":{"runFails":true}}"#).unwrap());
        let b = Buffer::new(&view, &journal);
        assert_eq!(b.lines[4].state_text, "failed · 1/2");
        assert_eq!((b.journal[6].what.as_str(), b.journal[6].detail.as_str()), ("retry", "by ana"));
    }
}
