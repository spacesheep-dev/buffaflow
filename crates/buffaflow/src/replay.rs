//! `buffaflow replay run.jsonl`: rebuild a run from its journal in memory and check the engine writes the same one.
//! The host answers each step as the journal says it did, the clock reads each entry's time, and the run is driven
//! by the same outside calls (signals, wakes, cancel, retry, reset) in the same order. As the TS CLI's replay.ts,
//! plus one thing: a run whose host answered later (over HTTP, steps side by side) is given each answer where the
//! journal has it, so steps that ran at once replay in the order they ended.
use buffaflow_core::memory::{FakeClock, MemoryBackend};
use buffaflow_core::testing::test_node_type;
use buffaflow_core::util::{deep_equal, is_blob_ref};
use buffaflow_core::*;
use buffaflow_core::json::{json, Value};
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet, VecDeque};
use std::rc::Rc;

pub struct Journal {
    pub run: String,
    /// Each entry as the journal's JSON.
    pub entries: Vec<Value>,
}

pub fn parse_journal(text: &str) -> std::result::Result<Journal, String> {
    let mut lines = text.lines().filter(|l| !l.trim().is_empty()).enumerate();
    let parse = |(n, line): (usize, &str)| parse_js(line).map_err(|e| format!("line {} isn't JSON: {e}", n + 1));
    let head = parse(lines.next().ok_or("the journal is empty")?)?;
    let (Some(format), Some(run)) = (head["format"].as_u64(), head["run"].as_str()) else { return Err("line 1 must be {\"format\":1,\"run\":\"…\"}: is this an export?".into()) };
    if format > JOURNAL_FORMAT as u64 {
        return Err(format!("journal format {format} is newer than this engine's {JOURNAL_FORMAT}"));
    }
    let entries = lines.map(parse).collect::<std::result::Result<Vec<_>, _>>()?;
    if entries.first().map(|e| &e["type"]) != Some(&json!("run_started")) {
        return Err("the journal's first entry must be run_started".into());
    }
    Ok(Journal { run: run.into(), entries })
}

/// Node types read off a graph, as the TS CLI's stand-in hosts infer them (types.ts): a type's ports are the ones
/// its nodes use.
fn infer_node_types(graph: &Value) -> HashMap<String, NodeTypeInfo> {
    let nodes = graph["nodes"].as_array().map_or(&[][..], Vec::as_slice);
    let type_of: HashMap<&str, &str> = nodes.iter().filter_map(|n| Some((n["id"].as_str()?, n["type"].as_str()?))).collect();
    let mut by_type: Vec<(String, Vec<PortSpec>, Vec<PortSpec>)> = Vec::new();
    fn entry<'a>(by_type: &'a mut Vec<(String, Vec<PortSpec>, Vec<PortSpec>)>, name: &str) -> &'a mut (String, Vec<PortSpec>, Vec<PortSpec>) {
        let at = by_type.iter().position(|t| t.0 == name).unwrap_or_else(|| {
            by_type.push((name.into(), vec![], vec![]));
            by_type.len() - 1
        });
        &mut by_type[at]
    }
    fn set(ports: &mut Vec<PortSpec>, name: &str, execution: Option<bool>) {
        match ports.iter_mut().find(|p| p.name == name) {
            Some(p) => p.execution = execution.unwrap_or(p.execution),
            None => ports.push(PortSpec { name: name.into(), execution: execution.unwrap_or(false), ..Default::default() }),
        }
    }
    for node in nodes {
        let Some(ty) = node["type"].as_str().filter(|t| !t.starts_with("flow.")) else { continue };
        let e = entry(&mut by_type, ty);
        for name in node["values"].as_object().into_iter().flat_map(|v| v.keys()) {
            set(&mut e.1, name, None);
        }
    }
    for wire in graph["wires"].as_array().into_iter().flatten() {
        let (from, to) = (&wire["from"], &wire["to"]);
        let (from_port, to_port) = (from["port"].as_str().unwrap_or(""), to["port"].as_str().unwrap_or(""));
        let execution = ["then", "failed", "timeout"].contains(&from_port) || to_port == "run" || wire["side"] == json!(true);
        if let Some(ty) = from["node"].as_str().and_then(|n| type_of.get(n)).filter(|t| !t.starts_with("flow.")) {
            set(&mut entry(&mut by_type, ty).2, from_port, Some(execution));
        }
        if let Some(ty) = to["node"].as_str().and_then(|n| type_of.get(n)).filter(|t| !t.starts_with("flow.")) {
            set(&mut entry(&mut by_type, ty).1, to_port, Some(execution));
        }
    }
    let mut out = HashMap::new();
    for (name, inputs, mut outputs) in by_type {
        let kind = if inputs.iter().any(|p| p.execution) {
            NodeKind::Action
        } else if outputs.iter().any(|p| p.execution) {
            NodeKind::Event
        } else {
            NodeKind::Value
        };
        if kind == NodeKind::Action {
            for port in ["then", "failed"] {
                if !outputs.iter().any(|p| p.name == port) {
                    outputs.push(PortSpec { name: port.into(), execution: true, ..Default::default() });
                }
            }
        }
        out.insert(name.clone(), NodeTypeInfo { name, kind, inputs, outputs, ..Default::default() });
    }
    out
}

/// What the host answered, step by step, read back from a journal.
struct ReplayHost {
    answers: Rc<RefCell<HashMap<String, VecDeque<Value>>>>,
    /// Set: a step's answer is held until the journal's next entry is that step's (step, the engine's number for
    /// the call). Unset: every step is answered at once, as a host in the engine's own process answers.
    later: Option<Rc<RefCell<Vec<(String, u64)>>>>,
    /// The run_started's node types: a type not in it was unknown then.
    seen: Obj,
    given: Option<Value>,
    inferred: HashMap<String, NodeTypeInfo>,
    required: HashMap<String, HashSet<String>>,
}
impl ReplayHost {
    fn new(entries: &[Value], graph: &Value, seen: Obj, given: Option<Value>) -> std::result::Result<Self, String> {
        let nodes = graph["nodes"].as_array().map_or(&[][..], Vec::as_slice);
        let type_of_node = |id: &str| nodes.iter().find(|n| n["id"] == json!(id)).and_then(|n| n["type"].as_str()).unwrap_or("");
        let mut node_of: HashMap<String, String> = HashMap::new();
        let mut answers: HashMap<String, VecDeque<Value>> = HashMap::new();
        let mut required: HashMap<String, HashSet<String>> = HashMap::new();
        let mut asked: HashSet<String> = HashSet::new();
        for e in entries {
            let (ty, Some(step)) = (e["type"].as_str().unwrap_or(""), e["step"].as_str()) else { continue };
            if ty == "step_started" {
                node_of.insert(step.into(), e["node"].as_str().unwrap_or("").into());
            }
            let node_type = type_of_node(node_of.get(step).map_or("", String::as_str));
            if node_type.starts_with("flow.") {
                continue;
            }
            let mut push = |result: Value| answers.entry(step.into()).or_default().push_back(result);
            match ty {
                // A new attempt (a person answered "retry"): the host answers it.
                "step_started" | "step_reset" => _ = asked.remove(step),
                "step_done" => {
                    if asked.remove(step) {
                        continue; // settled by a person's answer, not the host
                    }
                    if is_blob_ref(&e["outputs"]) {
                        return Err(format!("step {step}'s outputs are a blob: replay needs --db <the runs file> to read it"));
                    }
                    let mut done = json!({ "outputs": e["outputs"] });
                    if e["port"].as_str().is_some_and(|p| !p.is_empty()) {
                        done["port"] = e["port"].clone();
                    }
                    push(json!({ "done": done }));
                }
                "step_waiting" if !asked.contains(step) => push(json!({ "wait": e["wait"] })),
                "step_failed" => {
                    let message = e["message"].as_str().unwrap_or("");
                    if e["attempt"] == json!(0) {
                        // Failed before any host call. "missing input <port>" says its type requires that port.
                        let last = step.rsplit('.').next().unwrap_or(step);
                        let ty = if node_type.is_empty() { type_of_node(last.split('[').next().unwrap_or(last)) } else { node_type };
                        if let Some(port) = message.strip_prefix("missing input ").filter(|p| !p.is_empty() && !p.contains(char::is_whitespace) && !ty.is_empty()) {
                            required.entry(ty.into()).or_default().insert(port.into());
                        }
                    } else if e["then"].get("ask").is_some() {
                        asked.insert(step.into());
                        push(json!({ "failed": { "message": message, "unknownOutcome": true } }));
                    } else {
                        asked.remove(step);
                        push(json!({ "failed": { "message": message, "retryable": e["then"].get("retryAt").is_some() } }));
                    }
                }
                _ => {}
            }
        }
        Ok(ReplayHost { answers: Rc::new(RefCell::new(answers)), later: None, seen, given, inferred: infer_node_types(graph), required })
    }
}
impl Host for ReplayHost {
    fn node_type(&self, name: &str) -> Option<NodeTypeInfo> {
        let version = self.seen.get(name)?;
        let mut info = test_node_type(self.given.as_ref(), name).or_else(|| self.inferred.get(name).cloned())?;
        for port in self.required.get(name).into_iter().flatten() {
            match info.inputs.iter_mut().find(|p| &p.name == port) {
                Some(p) => p.required = true,
                None => info.inputs.push(PortSpec { name: port.clone(), required: true, ..Default::default() }),
            }
        }
        if let Some(v) = version.as_str().filter(|v| !v.is_empty()) {
            info.version = Some(v.into());
        }
        Some(info)
    }
    fn run_step(&self, req: &StepRequest, run_seq: u64) -> Option<Value> {
        if let Some(later) = &self.later {
            let mut later = later.borrow_mut();
            later.retain(|(step, _)| step != &req.step); // an attempt that timed out unanswered
            later.push((req.step.clone(), run_seq));
            return None;
        }
        Some(next_answer(&self.answers, &req.step))
    }
}
fn next_answer(answers: &RefCell<HashMap<String, VecDeque<Value>>>, step: &str) -> Value {
    let next = answers.borrow_mut().get_mut(step).and_then(VecDeque::pop_front);
    next.unwrap_or_else(|| json!({ "failed": { "message": format!("replay: the journal has no more answers for {step}"), "retryable": false } }))
}

/// The clock reads the time of the entry the engine writes next, so times, deadlines and retry times come out equal.
struct ReplayClock {
    times: Vec<f64>,
    written: Rc<Cell<usize>>,
    floor: Cell<f64>,
    /// The memory limiter's clock, kept at the same time.
    limiter: Rc<FakeClock>,
}
impl Clock for ReplayClock {
    fn now(&self) -> f64 {
        let at = self.times.get(self.written.get()).copied().unwrap_or(self.floor.get()).max(self.floor.get());
        self.floor.set(at);
        self.limiter.set(at);
        at
    }
}

pub struct ReplayResult {
    pub run: String,
    pub expected: usize,
    pub matched: usize,
    /// The first entry that differs: its place (from 1), what the journal has and what the engine wrote.
    pub diff: Option<(usize, Option<Value>, Option<Value>)>,
    pub status: Option<String>,
}

fn first_diff(expected: &[Value], got: &[Value]) -> Option<usize> {
    let differ = expected.iter().zip(got).position(|(a, b)| !deep_equal(a, b));
    differ.or((got.len() > expected.len()).then_some(expected.len()))
}

/// `blob` reads a big value back (from the runs file the journal came from); `host_file` gives a test graph's node
/// types and limits.
pub fn replay(journal: &Journal, blob: Option<&dyn Fn(&Value) -> Option<Value>>, host_file: Option<&Value>) -> std::result::Result<ReplayResult, String> {
    let expected = &journal.entries;
    // The host's answers and the run's input, with blobs read back. The comparison stays against the journal as written.
    let read = |v: &Value| if is_blob_ref(v) { blob.and_then(|b| b(v)).unwrap_or_else(|| v.clone()) } else { v.clone() };
    let resolved: Vec<Value> = expected
        .iter()
        .map(|e| {
            let mut e = e.clone();
            for key in ["input", "outputs"] {
                if matches!((e["type"].as_str(), key), (Some("run_started"), "input") | (Some("step_done"), "outputs")) {
                    e[key] = read(&e[key]);
                }
            }
            e
        })
        .collect();
    if is_blob_ref(&resolved[0]["input"]) {
        return Err("the run's input is a blob: replay needs --db <the runs file> to read it".into());
    }
    // A host in the engine's process answers each step at once; one over HTTP answers later, in any order. The
    // journal doesn't say which it was, so try the first and, when that differs, the second: the closer one counts.
    let at_once = attempt(journal, &resolved, host_file, false)?;
    if at_once.diff.is_none() {
        return Ok(at_once);
    }
    Ok(match attempt(journal, &resolved, host_file, true) {
        Ok(later) if later.diff.is_none() || later.matched > at_once.matched => later,
        _ => at_once,
    })
}

fn attempt(journal: &Journal, resolved: &[Value], host_file: Option<&Value>, later: bool) -> std::result::Result<ReplayResult, String> {
    let expected = &journal.entries;
    let first = &resolved[0];
    let mut host = ReplayHost::new(resolved, &first["graph"], first["nodeTypes"].as_object().cloned().unwrap_or_default(), host_file.and_then(|h| h.get("nodeTypes").cloned()))?;
    let backend = MemoryBackend::new(host_file.and_then(|h| h.get("limits").filter(|l| l.is_object()).cloned()));
    let pending: Rc<RefCell<Vec<(String, u64)>>> = Default::default();
    host.later = later.then(|| pending.clone());
    let answers = host.answers.clone();
    let got: Rc<RefCell<Vec<Value>>> = Default::default();
    let written = Rc::new(Cell::new(0));
    let clock = ReplayClock { times: expected.iter().map(|e| e["at"].as_f64().unwrap_or(0.0)).collect(), written: written.clone(), floor: Cell::new(first["at"].as_f64().unwrap_or(0.0)), limiter: backend.clock.clone() };
    struct OneId(String);
    impl Ids for OneId {
        fn run(&self) -> String {
            self.0.clone()
        }
    }
    let (sink, count, run) = (got.clone(), written.clone(), journal.run.clone());
    let options = Options {
        on_append: Some(Box::new(move |r, entries| {
            if r == run {
                sink.borrow_mut().extend(entries.iter().filter_map(|e| parse_js(&e.line()).ok()));
                count.set(sink.borrow().len());
            }
        })),
        ..Default::default()
    };
    let mut engine = Engine::new(Deps { clock: Box::new(clock), ids: Box::new(OneId(journal.run.clone())), ..backend.deps(host) }, options);

    let run = journal.run.as_str();
    let mut node_of: HashMap<&str, &str> = HashMap::new();
    for e in expected.iter().filter(|e| e["type"] == json!("step_started")) {
        node_of.insert(e["step"].as_str().unwrap_or(""), e["node"].as_str().unwrap_or(""));
    }
    let text = |v: &Value| v.as_str().filter(|s| !s.is_empty()).map(String::from);
    let start = StartRequest {
        scope: first["scope"].as_str().unwrap_or("").into(),
        workflow: text(&first["workflow"]),
        graph: first["graph"].clone(),
        input: Some(first["input"].clone()).filter(|i| !i.is_null()),
        start_key: text(&first["startKey"]),
        actor: first.get("actor").cloned(),
        trace: first.get("trace").cloned(),
    };
    let mut failure = engine.start(start).err();
    while failure.is_none() {
        let n = got.borrow().len();
        if first_diff(expected, &got.borrow()).is_some() || n >= expected.len() {
            break;
        }
        let next = &expected[n];
        let step = next["step"].as_str().unwrap_or("");
        let cancels = || {
            // A job_cancel_requested that a cancel wrote: the entries up to the next run_ended are all cancel requests.
            let rest = &expected[n..];
            let end = rest.iter().position(|e| e["type"] == json!("run_ended"));
            end.is_some_and(|end| rest[end]["status"] == json!("cancelled") && rest[..end].iter().all(|e| e["type"] == json!("job_cancel_requested")))
        };
        let ty = next["type"].as_str().unwrap_or("");
        let held = if matches!(ty, "step_done" | "step_failed" | "step_waiting") { pending.borrow().iter().position(|p| p.0 == step) } else { None };
        let give = |engine: &mut Engine, at: usize| {
            let (step, run_seq) = pending.borrow_mut().remove(at);
            let result = next_answer(&answers, &step);
            engine.answer(run, &step, run_seq, result)
        };
        let done = match ty {
            _ if held.is_some() => give(&mut engine, held.unwrap_or(0)),
            "signal_received" => buffaflow_core::json::from_value(next["signal"].clone()).map_err(|e| Error::Invalid(e.to_string())).and_then(|s| engine.signal(run, s)),
            "step_reset" if next["by"] == json!("retry") => engine.retry_step(run, step, next.get("actor").cloned()),
            "step_reset" => engine.reset_to_node(run, node_of.get(step).copied().unwrap_or(step), next.get("actor").cloned()),
            "run_ended" | "job_cancel_requested" if cancels() => {
                let end = expected[n..].iter().find(|e| e["type"] == json!("run_ended"));
                engine.cancel(run, end.and_then(|e| e["reason"].as_str()).unwrap_or("cancelled"))
            }
            _ => engine.wake(run),
        };
        failure = done.err();
        // Nothing moved and the host still owes an answer: give the oldest, so the diff shows what it leads to.
        if failure.is_none() && got.borrow().len() == n && !pending.borrow().is_empty() {
            failure = give(&mut engine, 0).err();
        }
        if got.borrow().len() == n {
            break; // nothing moved: the diff below says where
        }
    }
    if let Some(e) = failure {
        return Err(format!("the engine refused a call the journal records: {e}"));
    }
    let got = got.borrow();
    let at = first_diff(expected, &got).or((got.len() != expected.len()).then_some(got.len().min(expected.len())));
    Ok(ReplayResult {
        run: run.into(),
        expected: expected.len(),
        matched: at.unwrap_or(expected.len()),
        diff: at.map(|at| (at + 1, expected.get(at).cloned(), got.get(at).cloned())),
        status: engine.get_run(run).ok().flatten().map(|v| v.index.status),
    })
}
