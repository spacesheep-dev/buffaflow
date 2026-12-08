//! A canned host and a runner for test graphs: `testdata/graphs/<name>.json` + `<name>.host.json` in, a journal out
//! (docs/semantics.md, 9). The same files drive the TypeScript core, so the two journals can be compared.
use crate::contract::*;
use crate::engine::{Engine, Options};
use crate::memory::MemoryBackend;
use crate::util::{duration_ms, to_json, Error, Result};
use crate::json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

fn exec(names: &[&str]) -> Vec<PortSpec> {
    names.iter().map(|n| PortSpec { name: n.to_string(), execution: true, ..Default::default() }).collect()
}

/// The built-in test types, and the host file's own.
pub fn test_node_type(extra: Option<&Value>, name: &str) -> Option<NodeTypeInfo> {
    let ty = |kind, inputs: &[&str], outputs: &[&str]| NodeTypeInfo { name: name.into(), kind, inputs: exec(inputs), outputs: exec(outputs), ..Default::default() };
    if let Some(t) = extra.and_then(|e| e.get(name)) {
        let ports = |key: &str, unset: &[&str]| t.get(key).and_then(|p| crate::json::from_value(p.clone()).ok()).unwrap_or(exec(unset));
        let text = |key: &str| t.get(key).and_then(Value::as_str).map(String::from);
        let kind = t.get("kind").and_then(|k| crate::json::from_value(k.clone()).ok()).unwrap_or(NodeKind::Action);
        return Some(NodeTypeInfo {
            name: name.into(),
            kind,
            inputs: ports("inputs", &["run"]),
            outputs: ports("outputs", &["then", "failed", "timeout"]),
            timeout: text("timeout"),
            version: text("version"),
            ..Default::default()
        });
    }
    match name {
        "test.event" => Some(ty(NodeKind::Event, &[], &["then"])),
        "test.action" => Some(ty(NodeKind::Action, &["run"], &["then", "failed", "timeout"])),
        "test.approval" => Some(ty(NodeKind::Action, &["run"], &["then", "failed", "timeout", "yes", "no"])),
        "test.value" => Some(ty(NodeKind::Value, &[], &[])),
        _ => None,
    }
}

/// Canned answers by step id, node id or node type (looked up in that order): one per call, the last repeats.
pub struct CannedHost {
    pub file: Value,
    used: RefCell<HashMap<String, usize>>,
    /// The same key, attempt and resume always get the same answer: a host must be safe to call again.
    given: RefCell<HashMap<String, Option<Value>>>,
    /// Every run_step call, in order.
    pub calls: RefCell<Vec<StepRequest>>,
}
impl CannedHost {
    pub fn new(file: Value) -> Self {
        CannedHost { file, used: Default::default(), given: Default::default(), calls: Default::default() }
    }
}
impl Host for CannedHost {
    fn node_type(&self, name: &str) -> Option<NodeTypeInfo> {
        test_node_type(self.file.get("nodeTypes"), name)
    }
    fn run_step(&self, req: &StepRequest, _run_seq: u64) -> Option<Value> {
        self.calls.borrow_mut().push(req.clone());
        let steps = self.file.get("steps");
        let names = [req.step.as_str(), req.node["id"].as_str().unwrap_or(""), req.node["type"].as_str().unwrap_or("")];
        let key = names.into_iter().find(|k| steps.is_some_and(|s| s.get(k).is_some()));
        let call = format!("{}#{}#{}", req.key, req.attempt, req.resume.as_ref().map(to_json).unwrap_or_default());
        let answer = self
            .given
            .borrow_mut()
            .entry(call)
            .or_insert_with(|| {
                let key = key?;
                match &steps?[key] {
                    Value::Array(list) => {
                        let mut used = self.used.borrow_mut();
                        let n = *used.entry(key.to_string()).and_modify(|n| *n += 1).or_insert(1) - 1;
                        // The last answer repeats, except that a resumed call past the end gets the default below.
                        if n >= list.len() && req.resume.is_some() {
                            None
                        } else {
                            list.get(n.min(list.len().wrapping_sub(1))).cloned()
                        }
                    }
                    one => Some(one.clone()).filter(|a| req.resume.is_none() || a.get("wait").is_none()),
                }
            })
            .clone();
        let Some(answer) = answer else {
            return Some(match &req.resume {
                Some(Resume::Signal { signal }) => {
                    let p = signal.payload.clone().unwrap_or(Value::Null);
                    let mut done = json!({ "outputs": if p.is_object() { p.clone() } else { json!({ "value": p }) } });
                    if let Some(port) = p.get("port").filter(|port| port.is_string()) {
                        done["port"] = port.clone();
                    }
                    json!({ "done": done })
                }
                Some(_) => json!({ "done": { "port": "timeout" } }),
                None => json!({ "done": {} }),
            });
        };
        if answer.get("echo").is_some() {
            Some(json!({ "done": { "outputs": req.input } }))
        } else if let Some(message) = answer.get("throw") {
            Some(json!({ "failed": { "message": message, "retryable": true } }))
        } else if answer.get("hang").is_some() {
            None
        } else {
            Some(answer)
        }
    }
}

pub struct FixtureRun {
    pub run: String,
    /// export_journal's output.
    pub journal: String,
    pub engine: Engine,
    pub backend: MemoryBackend,
    pub host: Rc<CannedHost>,
}

/// Run one test graph to the end of its script on a fresh memory backend, with a fake clock and counting ids.
pub fn run_fixture(name: &str, graph: &Value, file: &Value) -> Result<FixtureRun> {
    run_fixture_on(name, graph, file, None)
}

/// The same run with its journal in `store` (None: memory), so any store is held to the same goldens.
pub fn run_fixture_on(name: &str, graph: &Value, file: &Value, store: Option<Rc<dyn Store>>) -> Result<FixtureRun> {
    run_fixture_with(name, graph, file, store, &|l| Box::new(l), &|engine, _, _, _, _, call| call(engine))
}

struct OneRun(String);
impl Ids for OneRun {
    fn run(&self) -> String {
        self.0.clone()
    }
}

/// Every change call of a fixture goes through one of these: (engine, a new engine over the same backend, the
/// backend's limiter, scope, run, the call).
pub type Around<'a> = &'a dyn Fn(&mut Engine, &dyn Fn() -> Engine, Option<&crate::memory::MemoryLimiter>, &str, &str, &mut dyn FnMut(&mut Engine) -> Result<()>) -> Result<()>;

/// The same run with the engine's limiter made from the backend's by `limiter`, and every change call made through
/// `around`: for a limiter the engine can't ask inside a call (tests/limiter_asks.rs).
pub fn run_fixture_with(name: &str, graph: &Value, file: &Value, store: Option<Rc<dyn Store>>, limiter: &dyn Fn(Rc<crate::memory::MemoryLimiter>) -> Box<dyn Limiter>, around: Around) -> Result<FixtureRun> {
    let backend = MemoryBackend::new(file.get("limits").cloned());
    let host = Rc::new(CannedHost::new(file.clone()));
    // A fixture starts one run: the backend's first id.
    let run = backend.ids.run();
    let make = || {
        let mut deps = backend.deps_on(host.clone(), store.clone());
        deps.limiter = backend.limiter.clone().map(limiter);
        // A start that is made again (its limiter slots were refused) is the same run.
        deps.ids = Box::new(OneRun(run.clone()));
        Engine::new(deps, Options::default())
    };
    let mut engine = make();
    let text = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).map(String::from);
    let scope = text(file, "scope").unwrap_or("space_test".into());
    let lim = backend.limiter.as_deref();
    let fire = |engine: &mut Engine, until: f64| -> Result<()> {
        for _guard in 0..100_000 {
            let Some((_, at)) = backend.timer.next().filter(|next| next.1 <= until) else { break };
            backend.clock.set(at);
            for due in backend.timer.take(backend.clock.now()) {
                around(engine, &make, lim, &scope, &due, &mut |engine| engine.wake(&due))?;
            }
        }
        Ok(())
    };
    let req = StartRequest {
        scope: scope.clone(),
        workflow: Some(text(file, "workflow").unwrap_or(name.into())),
        graph: graph.clone(),
        input: Some(file.get("input").filter(|v| !v.is_null()).cloned().unwrap_or(json!({}))),
        start_key: text(file, "startKey"),
        actor: file.get("actor").cloned(),
        trace: None,
    };
    let mut started = None;
    around(&mut engine, &make, lim, &scope, &run, &mut |engine| {
        started = Some(engine.start(req.clone())?.run);
        Ok(())
    })?;
    // A start that parked gave no answer: the run is the one it was to make.
    let run = started.unwrap_or_else(|| run.clone());
    for item in file.get("script").and_then(Value::as_array).into_iter().flatten() {
        if let Some(signal) = item.get("signal") {
            let signal: Signal = crate::json::from_value(signal.clone()).map_err(|e| Error::Invalid(e.to_string()))?;
            around(&mut engine, &make, lim, &scope, &run, &mut |engine| engine.signal(&run, signal.clone()))?;
        } else if let Some(advance) = item.get("advance") {
            let ms = advance.as_str().and_then(duration_ms).ok_or_else(|| Error::Invalid(format!("{name}: bad advance {advance}")))?;
            let target = backend.clock.0.get() + ms;
            fire(&mut engine, target)?;
            backend.clock.set(target);
        } else if let Some(reason) = text(item, "cancel") {
            around(&mut engine, &make, lim, &scope, &run, &mut |engine| engine.cancel(&run, &reason))?;
        } else if let Some(step) = text(item, "retryStep") {
            around(&mut engine, &make, lim, &scope, &run, &mut |engine| engine.retry_step(&run, &step, None))?;
        } else if let Some(node) = text(item, "resetToNode") {
            around(&mut engine, &make, lim, &scope, &run, &mut |engine| engine.reset_to_node(&run, &node, None))?;
        } else if item.get("restart").is_some() {
            engine = make();
            around(&mut engine, &make, lim, &scope, &run, &mut |engine| engine.wake(&run))?;
        } else if item.get("wake").is_some() {
            around(&mut engine, &make, lim, &scope, &run, &mut |engine| engine.wake(&run))?;
        }
    }
    fire(&mut engine, f64::MAX)?;
    let journal = engine.export_journal(&run)?;
    Ok(FixtureRun { run, journal, engine, backend, host })
}

/// bench/run.ts's scenarios: its graphs (bench/graphs.ts) and its host (bench/doubles.ts), for the native bench
/// (examples/bench.rs) and the wasm one (crates/wasm.mjs).
pub mod bench {
    use crate::contract::*;
    use crate::json::{json, Value};

    /// bench/doubles.ts's host: every bench.step is answered at once with its input; bench.wait parks for a year.
    pub struct BenchHost(Vec<NodeTypeInfo>);
    pub fn host() -> BenchHost {
        let exec = |name: &str| json!({ "name": name, "execution": true });
        let types = [
            ("bench.start", "event", json!([]), json!([exec("then"), { "name": "items", "type": "list<number>" }])),
            ("bench.step", "action", json!([exec("run"), { "name": "n", "type": "number" }]), json!([exec("then"), exec("failed"), { "name": "n", "type": "number" }])),
            ("bench.wait", "action", json!([exec("run")]), json!([exec("then"), exec("failed"), exec("timeout")])),
        ];
        BenchHost(
            types.map(|(name, kind, inputs, outputs)| crate::json::from_value(json!({ "name": name, "kind": kind, "inputs": inputs, "outputs": outputs, "version": "1" })).expect("a node type")).into(),
        )
    }
    impl Host for BenchHost {
        fn node_type(&self, name: &str) -> Option<NodeTypeInfo> {
            self.0.iter().find(|t| t.name == name).cloned()
        }
        fn run_step(&self, req: &StepRequest, _run_seq: u64) -> Option<Value> {
            Some(match req.node["type"].as_str() {
                Some("bench.wait") => json!({ "wait": { "on": "answer", "match": { "name": "answer", "where": { "step": req.step } }, "timeout": "366d" } }),
                Some("bench.start") => json!({ "done": { "outputs": { "items": req.input.get("items").cloned().unwrap_or(json!([])) } } }),
                _ => json!({ "done": { "outputs": { "n": req.input.get("n").cloned().unwrap_or(json!(0)) } } }),
            })
        }
    }

    fn wire(from: &str, port: &str, to: &str, to_port: &str) -> Value {
        json!({ "from": { "node": from, "port": port }, "to": { "node": to, "port": to_port } })
    }
    pub fn linear(n: usize, wait: bool) -> Value {
        let mut nodes = vec![json!({ "id": "start", "type": "bench.start" })];
        let mut wires = vec![];
        for i in 1..=n {
            nodes.push(json!({ "id": format!("s{i}"), "type": "bench.step", "values": { "n": i } }));
            wires.push(wire(&if i == 1 { "start".into() } else { format!("s{}", i - 1) }, "then", &format!("s{i}"), "run"));
        }
        if wait {
            nodes.push(json!({ "id": "park", "type": "bench.wait" }));
            wires.push(wire(&format!("s{n}"), "then", "park", "run"));
        }
        json!({ "nodes": nodes, "wires": wires, "version": format!("linear-{n}{}", if wait { "-wait" } else { "" }) })
    }
    pub fn for_each(n: usize, concurrency: usize) -> Value {
        let values = if concurrency == 1 { json!({}) } else { json!({ "concurrency": concurrency }) };
        let nodes = json!([{ "id": "start", "type": "bench.start" }, { "id": "each", "type": "flow.for_each", "values": values }, { "id": "body", "type": "bench.step" }]);
        let wires = json!([wire("start", "then", "each", "run"), wire("start", "items", "each", "items"), wire("each", "each", "body", "run"), wire("each", "item", "body", "n")]);
        json!({ "nodes": nodes, "wires": wires, "version": format!("for_each-{n}-x{concurrency}") })
    }

    /// A scenario's start request: "linear", "for_each", "for_each_100", or "parked" (linear 4,998 then a year's
    /// wait: 10,001 entries, for the resume bench).
    pub fn request(scenario: &str) -> StartRequest {
        let items = json!({ "items": (0..10_000).collect::<Vec<_>>() });
        let (graph, input) = match scenario {
            "linear" => (linear(1000, false), json!({})),
            "for_each" => (for_each(10_000, 1), items),
            "for_each_100" => (for_each(10_000, 100), items),
            _ => (linear(4998, true), json!({})),
        };
        StartRequest { scope: "bench".into(), workflow: Some("bench".into()), graph, input: Some(input), ..Default::default() }
    }
}

/// The Rust half of the TS↔Rust differential runner (crates/diff.ts): one job per line of JSON on stdin, one answer
/// per line on stdout. A job is a test fixture, a graph to check, or a trace of calls the TypeScript engine was
/// given. `store` gives each job a fresh store for its journals (None: memory).
pub mod diff {
    use super::run_fixture_on;
    use crate::memory::MemoryBackend;
    use crate::*;
    use crate::json::{json, Value};
    use std::cell::RefCell;
    use std::collections::VecDeque;
    use std::io::{BufRead, Write};
    use std::rc::Rc;

    /// Answers what the TypeScript host answered, call for call; a call it never answered stays unanswered.
    struct TraceHost(Value);
    impl Host for TraceHost {
        fn node_type(&self, name: &str) -> Option<NodeTypeInfo> {
            crate::json::from_value(self.0["nodeTypes"].get(name)?.clone()).ok()
        }
        fn run_step(&self, req: &StepRequest, _run_seq: u64) -> Option<Value> {
            let call = format!("{}#{}#{}", req.key, req.attempt, req.resume.as_ref().map(to_json).unwrap_or_default());
            let answer = self.0["answers"].get(&call)?;
            answer.get("res").cloned().or_else(|| Some(json!({ "failed": { "message": answer.get("throw")?, "retryable": true } })))
        }
    }
    struct TraceIds(RefCell<VecDeque<String>>);
    impl Ids for TraceIds {
        fn run(&self) -> String {
            self.0.borrow_mut().pop_front().unwrap_or("run_none".into())
        }
    }

    fn trace(job: &Value, store: Option<Rc<dyn Store>>) -> Result<Value> {
        let backend = MemoryBackend::new(job.get("limits").filter(|l| l.is_object()).cloned());
        let host = Rc::new(TraceHost(job.clone()));
        let ids: Vec<String> = crate::json::from_value(job["ids"].clone()).unwrap_or_default();
        let queue = Rc::new(TraceIds(RefCell::new(ids.iter().cloned().collect())));
        let make = || Engine::new(Deps { ids: Box::new(queue.clone()), ..backend.deps_on(host.clone(), store.clone()) }, Options::default());
        let mut engine = make();
        let mut errors = Vec::new();
        // What the stores said when asked ("row": a run's index row; "list": the ids ListRuns gives, every page).
        let mut seen: Vec<Value> = Vec::new();
        let said = |r: &RunIndexRow| parse_js(&to_json(r)).unwrap_or(Value::Null);
        for op in job["ops"].as_array().into_iter().flatten() {
            let text = |key: &str| op[key].as_str().unwrap_or("").to_string();
            backend.clock.0.set(op["now"].as_f64().unwrap_or(backend.clock.0.get()));
            let invalid = |e: crate::json::Error| Error::Invalid(e.to_string());
            let done = match op["op"].as_str().unwrap_or("") {
                "restart" => {
                    engine = make();
                    continue;
                }
                "row" => {
                    let row = match &store {
                        Some(s) => s.get_index(&text("run")),
                        None => backend.store.get_index(&text("run")),
                    };
                    seen.push(match row {
                        Ok(row) => row.map_or(Value::Null, |r| said(&r)),
                        Err(e) => json!({ "err": e.code() }),
                    });
                    continue;
                }
                "list" => {
                    seen.push(match listed(&engine, &op["q"]) {
                        Ok(ids) => ids.into(),
                        Err(e) => json!({ "err": e.code() }),
                    });
                    continue;
                }
                "start" => crate::json::from_value(op["req"].clone()).map_err(invalid).and_then(|req| engine.start(req).map(|_| ())),
                "signal" => crate::json::from_value(op["signal"].clone()).map_err(invalid).and_then(|s| engine.signal(&text("run"), s)),
                "cancel" => engine.cancel(&text("run"), &text("reason")),
                "wake" => engine.wake(&text("run")),
                "retryStep" => engine.retry_step(&text("run"), &text("step"), None),
                "resetToNode" => engine.reset_to_node(&text("run"), &text("node"), None),
                other => Err(Error::Invalid(format!("unknown op {other}"))),
            };
            errors.push(done.err().map(|e| e.code()));
        }
        let journals: Vec<Value> = ids.iter().map(|run| engine.export_journal(run).map_or(Value::Null, Value::from)).collect();
        if seen.is_empty() {
            return Ok(json!({ "journals": journals, "errors": errors }));
        }
        Ok(json!({ "journals": journals, "errors": errors, "seen": seen }))
    }

    /// Every run ListRuns gives for the query, page after page (a cursor is each store's own, so the pages are read here).
    fn listed(engine: &Engine, q: &Value) -> Result<Vec<String>> {
        let mut q: ListRunsQuery = crate::json::from_value(q.clone()).map_err(|e| Error::Invalid(e.to_string()))?;
        let mut ids = Vec::new();
        loop {
            let page = engine.list_runs(&q)?;
            ids.extend(page.runs.into_iter().map(|r| r.run));
            match page.cursor {
                Some(cursor) if ids.len() < 1000 => q.cursor = Some(cursor),
                _ => return Ok(ids),
            }
        }
    }

    /// A journal's entries to the row a store would keep for them.
    fn row(job: &Value) -> Result<Value> {
        let invalid = |e: crate::json::Error| Error::Invalid(e.to_string());
        let entries = job["entries"].as_array().into_iter().flatten().map(|e| crate::json::from_value::<Entry>(e.clone()).map_err(invalid)).collect::<Result<Vec<_>>>()?;
        let st = crate::state::replay(entries.iter(), &crate::state::permissive)?;
        Ok(json!({ "row": st.map_or(Value::Null, |st| parse_js(&to_json(&st.index_row())).unwrap_or(Value::Null)) }))
    }

    pub fn main(store: &dyn Fn() -> Option<Rc<dyn Store>>) {
        let out = std::io::stdout();
        for line in std::io::stdin().lock().lines() {
            let answer = parse_js(&line.expect("stdin")).and_then(|job| match job["kind"].as_str() {
                Some("fixture") => run_fixture_on(job["name"].as_str().unwrap_or(""), &job["graph"], &job["host"], store()).map(|r| json!({ "journal": r.journal })),
                Some("check") => {
                    let host = TraceHost(job.clone());
                    Ok(json!({ "problems": check_graph(&job["graph"], &|name| host.node_type(name)) }))
                }
                Some("row") => row(&job),
                _ => trace(&job, store()),
            });
            let answer = answer.unwrap_or_else(|e| json!({ "error": e.to_string(), "code": e.code() }));
            writeln!(out.lock(), "{}", to_json(&answer)).expect("stdout");
        }
    }
}
