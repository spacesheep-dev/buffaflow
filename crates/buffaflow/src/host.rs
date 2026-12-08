//! The host, over HTTP: HostService (proto/buffaflow/v1/host.proto) as Connect's JSON at a URL. The same three calls
//! the Worker makes on Spacesheep's GraphSteps: RunStep, CancelJob, ListNodeTypes. Nothing of any host is in here.
use crate::http::{post_json, CallError};
use crate::util::now_ms;
use crate::wire;
use buffaflow_core::{to_json, Host, NodeTypeInfo, StepRequest};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// A step's answer, when it comes: for `Engine::answer`.
pub struct Answer {
    pub run: String,
    pub step: String,
    pub run_seq: u64,
    pub result: Value,
}

type Job = Box<dyn FnOnce() + Send>;
/// How many host calls are out at once.
const CALLS_AT_ONCE: usize = 32;

pub struct HttpHost {
    /// The host's URL, without a trailing slash. None: no host, and every step fails saying so.
    pub base: Option<String>,
    /// Node types the host listed, with when they were asked for. None: it has no such type.
    types: RefCell<HashMap<String, (Option<NodeTypeInfo>, f64)>>,
    on_answer: Arc<dyn Fn(Answer) + Send + Sync>,
    /// Calls sent and not yet answered, by run: a run with none has settled in this process.
    pub out: RefCell<HashMap<String, usize>>,
    jobs: RefCell<Option<Sender<Job>>>,
}

fn failed(message: String, retryable: bool) -> Value {
    json!({ "failed": { "message": message, "retryable": retryable } })
}

impl HttpHost {
    pub fn new(base: Option<String>, on_answer: impl Fn(Answer) + Send + Sync + 'static) -> Self {
        HttpHost { base: base.map(|b| b.trim_end_matches('/').to_string()), types: Default::default(), on_answer: Arc::new(on_answer), out: Default::default(), jobs: Default::default() }
    }
    /// Run on one of a few threads: a For each of thousands doesn't start thousands.
    fn spawn(&self, job: Job) {
        let mut jobs = self.jobs.borrow_mut();
        let tx = jobs.get_or_insert_with(|| {
            let (tx, rx) = channel::<Job>();
            let rx = Arc::new(Mutex::new(rx));
            for _ in 0..CALLS_AT_ONCE {
                let rx = rx.clone();
                std::thread::spawn(move || loop {
                    let job = rx.lock().expect("the queue's lock").recv();
                    match job {
                        Ok(job) => job(),
                        Err(_) => return,
                    }
                });
            }
            tx
        });
        let _ = tx.send(job);
    }
    fn call(base: &str, method: &str, body: &Value, timeout: Duration) -> Result<(u16, Value), CallError> {
        let (status, bytes) = post_json(&format!("{base}/buffaflow.v1.HostService/{method}"), to_json(body).as_bytes(), timeout)?;
        Ok((status, serde_json::from_slice(&bytes).unwrap_or(Value::Null)))
    }
    /// ListNodeTypes for these names (none: every type), kept for `node_type`. Err: why the host couldn't be asked.
    pub fn load(&self, names: &[String], scope: Option<&str>, actor: Option<&Value>) -> Result<Vec<NodeTypeInfo>, String> {
        let base = self.base.as_ref().ok_or("no host: give one with --host <url>")?;
        let mut req = json!({ "names": names });
        if let Some(scope) = scope {
            req["scope"] = scope.into();
        }
        if let Some(actor) = actor {
            req["actor"] = actor.clone();
        }
        let (status, body) = Self::call(base, "ListNodeTypes", &req, Duration::from_secs(10)).map_err(|e| match e {
            CallError::Unreachable(e) => format!("host unreachable: {e}"),
            CallError::NoAnswer => format!("host {base} gave no answer"),
        })?;
        if status != 200 {
            return Err(format!("host answered {status}: {}", body["message"].as_str().unwrap_or("")));
        }
        let now = now_ms();
        let mut types = self.types.borrow_mut();
        let mut out = Vec::new();
        for t in body["types"].as_array().into_iter().flatten() {
            let Some(info) = wire::node_type_from(t).ok().and_then(|t| serde_json::from_value::<NodeTypeInfo>(t).ok()) else { continue };
            types.insert(info.name.clone(), (Some(info.clone()), now));
            out.push(info);
        }
        for name in names.iter().filter(|n| !out.iter().any(|t| &t.name == *n)) {
            types.insert(name.clone(), (None, now));
        }
        Ok(out)
    }
    /// Ask once for every host type a graph names that isn't known yet, before the engine walks it.
    pub fn learn(&self, graph: &Value, scope: Option<&str>, actor: Option<&Value>) {
        let now = now_ms();
        let mut names: Vec<String> = Vec::new();
        for node in graph["nodes"].as_array().into_iter().flatten() {
            let Some(name) = node["type"].as_str().filter(|n| !n.starts_with("flow.")) else { continue };
            let fresh = self.types.borrow().get(name).is_some_and(|(t, at)| t.is_some() || now - at < 5000.0);
            if !fresh && !names.iter().any(|n| n == name) {
                names.push(name.into());
            }
        }
        if !names.is_empty() {
            if let Err(e) = self.load(&names, scope, actor) {
                eprintln!("buffaflow: node types: {e}");
            }
        }
    }
}

impl Host for HttpHost {
    fn node_type(&self, name: &str) -> Option<NodeTypeInfo> {
        if name.starts_with("flow.") {
            return None;
        }
        // A type the host didn't have is asked for again after 5 s.
        if let Some((info, at)) = self.types.borrow().get(name) {
            if info.is_some() || now_ms() - at < 5000.0 {
                return info.clone();
            }
        }
        self.load(&[name.to_string()], None, None).ok()?.into_iter().find(|t| t.name == name)
    }

    /// Sent on another thread; the answer comes back through `on_answer`. What a failed call means follows the TS
    /// CLI's HTTP host: unreachable or a 5xx is retried, no answer by the deadline is an unknown outcome.
    fn run_step(&self, req: &StepRequest, run_seq: u64) -> Option<Value> {
        let Some(base) = self.base.clone() else {
            return Some(failed(format!("no host for {}: give one with --host <url>", req.node["type"].as_str().unwrap_or("this node")), false));
        };
        let body = match serde_json::to_value(req).map_err(|e| e.to_string()).and_then(|r| wire::step_request_to(&r).map_err(|e| e.to_string())) {
            Ok(body) => body,
            Err(e) => return Some(failed(format!("the step can't be sent to a host: {e}"), false)),
        };
        let (run, step, deadline, on_answer) = (req.run.clone(), req.step.clone(), req.deadline, self.on_answer.clone());
        *self.out.borrow_mut().entry(run.clone()).or_default() += 1;
        self.spawn(Box::new(move || {
            let timeout = (deadline - now_ms()).max(1.0);
            let result = match Self::call(&base, "RunStep", &body, Duration::from_millis(timeout as u64)) {
                Err(CallError::Unreachable(e)) => failed(format!("host unreachable: {e}"), true),
                Err(CallError::NoAnswer) => json!({ "failed": { "message": format!("host gave no answer in {timeout}ms"), "unknownOutcome": true } }),
                Ok((200, answer)) => wire::step_result_from(&answer).unwrap_or_else(|e| failed(format!("host answer isn't a step result: {e}"), false)),
                Ok((status, answer)) => failed(format!("host answered {status}: {}", answer["message"].as_str().unwrap_or("").chars().take(200).collect::<String>()), status >= 500),
            };
            on_answer(Answer { run, step, run_seq, result });
        }));
        None
    }

    fn cancel_job(&self, run: &str, step: &str, job: &str, key: &str) {
        let Some(base) = self.base.clone() else { return };
        let body = json!({ "run": run, "step": step, "job": job, "key": key });
        self.spawn(Box::new(move || _ = Self::call(&base, "CancelJob", &body, Duration::from_secs(10))));
    }
}
