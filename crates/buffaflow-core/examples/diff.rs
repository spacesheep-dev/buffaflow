//! The Rust half of the TS↔Rust differential runner (crates/diff.ts): one job per line of JSON on stdin, one answer
//! per line on stdout. A job is a test fixture, a graph to check, or a trace of calls the TypeScript engine was given.
use buffaflow_core::memory::MemoryBackend;
use buffaflow_core::testing::run_fixture;
use buffaflow_core::*;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::io::{BufRead, Write};
use std::rc::Rc;

/// Answers what the TypeScript host answered, call for call; a call it never answered stays unanswered.
struct TraceHost(Value);
impl Host for TraceHost {
    fn node_type(&self, name: &str) -> Option<NodeTypeInfo> {
        serde_json::from_value(self.0["nodeTypes"].get(name)?.clone()).ok()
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

fn trace(job: &Value) -> Result<Value> {
    let backend = MemoryBackend::new(job.get("limits").filter(|l| l.is_object()).cloned());
    let host = Rc::new(TraceHost(job.clone()));
    let ids: Vec<String> = serde_json::from_value(job["ids"].clone()).unwrap_or_default();
    let queue = Rc::new(TraceIds(RefCell::new(ids.iter().cloned().collect())));
    let make = || Engine::new(Deps { ids: Box::new(queue.clone()), ..backend.deps(host.clone()) }, Options::default());
    let mut engine = make();
    let mut errors = Vec::new();
    for op in job["ops"].as_array().into_iter().flatten() {
        let text = |key: &str| op[key].as_str().unwrap_or("").to_string();
        backend.clock.0.set(op["now"].as_f64().unwrap_or(backend.clock.0.get()));
        let invalid = |e: serde_json::Error| Error::Invalid(e.to_string());
        let done = match op["op"].as_str().unwrap_or("") {
            "restart" => {
                engine = make();
                continue;
            }
            "start" => serde_json::from_value(op["req"].clone()).map_err(invalid).and_then(|req| engine.start(req).map(|_| ())),
            "signal" => serde_json::from_value(op["signal"].clone()).map_err(invalid).and_then(|s| engine.signal(&text("run"), s)),
            "cancel" => engine.cancel(&text("run"), &text("reason")),
            "wake" => engine.wake(&text("run")),
            "retryStep" => engine.retry_step(&text("run"), &text("step"), None),
            "resetToNode" => engine.reset_to_node(&text("run"), &text("node"), None),
            other => Err(Error::Invalid(format!("unknown op {other}"))),
        };
        errors.push(done.err().map(|e| e.code()));
    }
    let journals: Vec<Value> = ids.iter().map(|run| engine.export_journal(run).map_or(Value::Null, Value::from)).collect();
    Ok(json!({ "journals": journals, "errors": errors }))
}

fn main() {
    let out = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let answer = parse_js(&line.expect("stdin")).and_then(|job| match job["kind"].as_str() {
            Some("fixture") => run_fixture(job["name"].as_str().unwrap_or(""), &job["graph"], &job["host"]).map(|r| json!({ "journal": r.journal })),
            Some("check") => {
                let host = TraceHost(job.clone());
                Ok(json!({ "problems": check_graph(&job["graph"], &|name| host.node_type(name)) }))
            }
            _ => trace(&job),
        });
        let answer = answer.unwrap_or_else(|e| json!({ "error": e.to_string(), "code": e.code() }));
        writeln!(out.lock(), "{}", to_json(&answer)).expect("stdout");
    }
}
