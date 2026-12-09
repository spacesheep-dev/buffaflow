//! The host, over HTTP: HostService (proto/buffaflow/v1/host.proto) as Connect's JSON at a URL. The same three calls
//! the Worker makes on Spacesheep's GraphSteps: RunStep, CancelJob, ListNodeTypes. Nothing of any host is in here.
//! Node types made from a host's protos (`--protos`) aren't asked for: each runs as its own RPC, over Connect's JSON.
use crate::http::{post_json, CallError};
use crate::util::now_ms;
use crate::wire;
use buffaflow_core::protos::{RefPorts, RefShape};
use buffaflow_core::{to_json, types_fit, Host, NodeTypeInfo, Obj, StepRequest};
use buffaflow_core::json::{json, Value};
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
    /// The Connect URL that node types from protos are called at, and those types.
    pub rpcs: RefCell<Option<(String, Vec<NodeTypeInfo>)>>,
    /// Those types' ports whose field is a ref message (`BoardRef {id}`), inputs then outputs (protos::ref_ports).
    refs: RefCell<RefPorts>,
}

/// A ref port's value as the other side has it: a full name (or a list of them) as its message, or back.
fn each(v: &Value, one: impl Fn(&Value) -> Option<Value>) -> Value {
    match v {
        Value::Array(items) => items.iter().map(|i| one(i).unwrap_or_else(|| i.clone())).collect(),
        v => one(v).unwrap_or_else(|| v.clone()),
    }
}

/// What proto3's JSON leaves out of an answer for a port of this type: its zero. None: a message, or no type.
fn zero(ty: &str) -> Option<Value> {
    match ty {
        "string" | "bytes" => Some("".into()),
        "bool" => Some(false.into()),
        "object" => Some(json!({})),
        t if t.starts_with("list") => Some(json!([])),
        t if !t.is_empty() && types_fit(Some(t), Some("number")) => Some(0.into()),
        _ => None,
    }
}

fn failed(message: String, retryable: bool) -> Value {
    json!({ "failed": { "message": message, "retryable": retryable } })
}

impl HttpHost {
    pub fn new(base: Option<String>, on_answer: impl Fn(Answer) + Send + Sync + 'static) -> Self {
        HttpHost { base: base.map(|b| b.trim_end_matches('/').to_string()), types: Default::default(), on_answer: Arc::new(on_answer), out: Default::default(), jobs: Default::default(), rpcs: Default::default(), refs: Default::default() }
    }
    /// Node types from protos (buffaflow_core::node_types_from), each run as its RPC at `base`. Known for good: the
    /// host is never asked for them.
    /// `refs`: their ports that carry a resource's full name as a ref message (protos::ref_ports).
    pub fn use_protos(&self, base: &str, types: Vec<NodeTypeInfo>, refs: RefPorts) {
        *self.refs.borrow_mut() = refs;
        self.types.borrow_mut().extend(types.iter().map(|t| (t.name.clone(), (Some(t.clone()), f64::INFINITY))));
        *self.rpcs.borrow_mut() = Some((base.trim_end_matches('/').to_string(), types));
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
        Self::post(&format!("{base}/buffaflow.v1.HostService/{method}"), body, timeout)
    }
    fn post(url: &str, body: &Value, timeout: Duration) -> Result<(u16, Value), CallError> {
        let (status, bytes) = post_json(url, to_json(body).as_bytes(), timeout)?;
        Ok((status, buffaflow_core::json::from_slice(&bytes).unwrap_or(Value::Null)))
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
            let Some(info) = wire::node_type_from(t).ok().and_then(|t| buffaflow_core::json::from_value::<NodeTypeInfo>(t).ok()) else { continue };
            // a type from protos is that, whatever the host says
            if types.get(&info.name).is_some_and(|(_, at)| at.is_infinite()) {
                continue;
            }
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
        let name = req.node["type"].as_str().unwrap_or("this node");
        let rpc = self.rpcs.borrow().as_ref().and_then(|(base, types)| Some((base.clone(), types.iter().find(|t| t.name == name)?.clone())));
        let (url, body, answered): (String, Value, Box<dyn FnOnce(Value) -> Value + Send>) = match rpc {
            // A type from protos is its RPC: its data inputs are the request, and the response is its outputs, with
            // what proto3's JSON leaves out (an empty list, a zero) put back.
            Some((base, t)) => {
                let (service, method) = t.name.rsplit_once('.').unwrap_or_default();
                // a resource's full name goes as its ref message, and a ref message comes back as a full name
                let (ins, outs) = self.refs.borrow().get(&t.name).cloned().unwrap_or_default();
                let shape = |shapes: &[(String, RefShape)], port: &str| shapes.iter().find(|s| s.0 == port).map(|s| s.1.clone());
                let request: Obj = t.inputs.iter().filter(|p| !p.execution).filter_map(|p| {
                    let v = req.input.get(&p.name)?;
                    Some((p.name.clone(), match shape(&ins, &p.name) {
                        Some(s) => each(v, |n| s.to_message(n.as_str()?)),
                        None => v.clone(),
                    }))
                }).collect();
                let zeros: Obj = t.outputs.iter().filter_map(|p| Some((p.name.clone(), zero(p.ty.as_deref()?)?))).collect();
                let answered = move |answer: Value| {
                    let mut outputs = zeros;
                    outputs.extend(answer.as_object().into_iter().flatten().map(|(k, v)| (k.clone(), match shape(&outs, k) {
                        Some(s) => each(v, |m| s.to_name(m).map(Value::from)),
                        None => v.clone(),
                    })));
                    json!({ "done": { "outputs": outputs } })
                };
                (format!("{base}/{service}/{method}"), request.into(), Box::new(answered))
            }
            None => {
                let Some(base) = self.base.clone() else {
                    return Some(failed(format!("no host for {name}: give one with --host <url>"), false));
                };
                let body = match wire::step_request_to(&buffaflow_core::json::to_value(req)).map_err(|e| e.to_string()) {
                    Ok(body) => body,
                    Err(e) => return Some(failed(format!("the step can't be sent to a host: {e}"), false)),
                };
                let answered = |answer: Value| wire::step_result_from(&answer).unwrap_or_else(|e| failed(format!("host answer isn't a step result: {e}"), false));
                (format!("{base}/buffaflow.v1.HostService/RunStep"), body, Box::new(answered))
            }
        };
        let (run, step, deadline, on_answer) = (req.run.clone(), req.step.clone(), req.deadline, self.on_answer.clone());
        *self.out.borrow_mut().entry(run.clone()).or_default() += 1;
        self.spawn(Box::new(move || {
            let timeout = (deadline - now_ms()).max(1.0);
            let result = match Self::post(&url, &body, Duration::from_millis(timeout as u64)) {
                Err(CallError::Unreachable(e)) => failed(format!("host unreachable: {e}"), true),
                Err(CallError::NoAnswer) => json!({ "failed": { "message": format!("host gave no answer in {timeout}ms"), "unknownOutcome": true } }),
                Ok((200, answer)) => answered(answer),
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
