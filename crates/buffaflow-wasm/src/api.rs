//! The ops of `call` (README.md): one engine per handle, one run per engine. A change op that can't finish inside
//! the call (it took limiter slots the Worker must be asked for, or it read shared state that isn't here) answers
//! `open` with its needs; the `answer` that brings them finishes it, or makes it again.
use crate::io::{self, Io, Out};
use buffaflow_core::*;
use buffaflow_core::json::{json, Value};
use std::cell::RefCell;
use std::rc::Rc;

struct Handle {
    run: String,
    engine: Engine,
    out: Rc<RefCell<Out>>,
    /// Start gives a run with no trace of its own a new one.
    trace: bool,
    open: Option<Open>,
    /// The needs the caller knows are waiting: those of the last answer, said there or worked out from it.
    known: Vec<String>,
    /// The needs this call's request answers.
    answered: Vec<String>,
    /// The step needs an open `answer` op answered: kept to make the op again, and no longer waiting for the caller.
    owed: Vec<String>,
    /// This call's answer says `pending` whatever it is (the `pending` op).
    say_pending: bool,
    /// No answer yet: the first one says `pending`, so a caller that reloads the run never works from an old view.
    fresh: bool,
}
/// A change op that stopped inside its transaction: nothing of it is written.
struct Open {
    /// The request, to make it again.
    request: Vec<u8>,
    /// The needs it waits for: the need's id and, for a limiter need, its node type.
    limiter: Vec<(String, String)>,
    shared: Option<String>,
}

thread_local!(static HANDLES: RefCell<Vec<Option<Handle>>> = const { RefCell::new(Vec::new()) });

fn invalid(message: &str) -> Error {
    Error::Invalid(message.into())
}
fn error_of(e: &Error) -> Value {
    json!({ "code": e.code(), "message": e.to_string() })
}
fn text<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key].as_str().ok_or_else(|| Error::Invalid(format!("{key} must be a string")))
}

/// A span in the trace of `parent` ({traceparent, tracestate?}), as a context of its own. With no parent, or one
/// that isn't W3C trace context: a new sampled trace when `root`, else none.
pub fn child_trace(parent: Option<&Value>, root: bool) -> Option<Value> {
    let is_hex = |s: &str, len: usize| s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit()) && s.bytes().any(|b| b != b'0');
    let mut span = [0u8; 8];
    let given = parent.and_then(|p| p["traceparent"].as_str()).and_then(|tp| {
        let parts: Vec<&str> = tp.split('-').collect();
        (parts.len() == 4 && parts[0] == "00" && is_hex(parts[1], 32) && is_hex(parts[2], 16) && parts[3].len() == 2).then(|| (parts[1].to_string(), parts[3].to_string()))
    });
    let (trace, flags) = match given {
        Some(given) => given,
        None if root => {
            let mut id = [0u8; 16];
            io::random(&mut id);
            (io::hex(&id), "01".to_string())
        }
        None => return None,
    };
    io::random(&mut span);
    let mut out = json!({ "traceparent": format!("00-{trace}-{}-{flags}", io::hex(&span)) });
    if let Some(state) = parent.and_then(|p| p.get("tracestate")).filter(|s| s.is_string()) {
        out["tracestate"] = state.clone();
    }
    Some(out)
}

/// One request in, one answer out. Never panics on bad input: the answer is an error.
pub fn call(input: Vec<u8>) -> String {
    let mut req: Value = match buffaflow_core::json::from_slice(&input) {
        Ok(req) => req,
        Err(e) => return to_json(&json!({ "error": error_of(&Error::Invalid(format!("not JSON: {e}"))), "open": false })),
    };
    let plain = |r: Result<String>| match r {
        Ok(result) => format!("{{\"result\":{result},\"open\":false}}"),
        Err(e) => to_json(&json!({ "error": error_of(&e), "open": false })),
    };
    let op = req["op"].as_str().unwrap_or("").to_string();
    if op != "answer" {
        util::js_normalise(&mut req); // a step's result is normalised by the engine, once
    }
    match op.as_str() {
        "new" => return plain(new(&req)),
        "check" | "timeouts" | "flow_node_types" | "node_types_from" => return plain(Ok(of_graph(&op, &req))),
        _ => {}
    }
    let at = req["handle"].as_f64().unwrap_or(0.0) as usize;
    let Some(mut h) = HANDLES.with_borrow_mut(|all| all.get_mut(at.wrapping_sub(1)).and_then(Option::take)) else { return plain(Err(invalid("no such handle"))) };
    if op == "drop" {
        return plain(Ok("null".into()));
    }
    let answer = h.op(&op, &mut req, input);
    HANDLES.with_borrow_mut(|all| all[at - 1] = Some(h));
    answer
}

/// The ops that ask about a graph, with no handle. Kept out of `call`, as `new` and `Handle::op` are: an isolate
/// compiles a function the first time it is called, whole, and `call` is in every first call.
#[inline(never)]
fn of_graph(op: &str, req: &Value) -> String {
    if op == "flow_node_types" {
        return to_json(&flow_node_types());
    }
    if op == "node_types_from" {
        return to_json(&buffaflow_core::node_types_from(&req["set"]));
    }
    let types = &req["types"];
    let by_name = |name: &str| -> Option<NodeTypeInfo> {
        let found = match types {
            Value::Array(list) => list.iter().find(|t| t["name"] == name),
            other => other.get(name),
        };
        flow_node_types().into_iter().find(|t| t.name == name).or_else(|| found.and_then(|t| buffaflow_core::json::from_value(t.clone()).ok()))
    };
    if op == "check" {
        return format!("{{\"problems\":{}}}", to_json(&check_graph(&req["graph"], &by_name)));
    }
    let plan = compile(&req["graph"], &by_name);
    let nodes: Obj = plan.nodes.iter().map(|p| (p.id.clone(), json!({ "type": p.type_name, "timeoutMs": p.timeout_ms }))).collect();
    let shared: Vec<&str> = plan.fields.iter().filter(|f| f.2).map(|f| f.0.as_str()).collect();
    to_json(&json!({ "nodes": nodes, "sharedFields": shared }))
}

#[inline(never)]
fn new(req: &Value) -> Result<String> {
    let run = text(req, "run")?;
    let o = &req["options"];
    let mut options = Options { max_cached_runs: 1, ..Options::default() };
    if let Some(n) = o["maxJournalEntries"].as_f64() {
        options.max_journal_entries = n as u64;
    }
    if let Some(n) = o["maxItemsBytes"].as_f64() {
        options.max_items_bytes = n as usize;
    }
    let limited: Vec<String> = o["limited"].as_array().into_iter().flatten().filter_map(|t| t.as_str().map(String::from)).collect();
    let out = Rc::new(RefCell::new(Out::default()));
    let io = Io { run: run.into(), out: out.clone(), limited: limited.into() };
    let handle = Handle { run: run.to_string(), engine: Engine::new(io.deps(), options), out, trace: o["trace"] == true, open: None, known: Vec::new(), answered: Vec::new(), owed: Vec::new(), say_pending: false, fresh: true };
    HANDLES.with_borrow_mut(|all| {
        let at = all.iter().position(Option::is_none).unwrap_or_else(|| {
            all.push(None);
            all.len() - 1
        });
        all[at] = Some(handle);
        Ok(format!("{{\"handle\":{}}}", at + 1))
    })
}

impl Handle {
    #[inline(never)]
    fn op(&mut self, op: &str, req: &mut Value, input: Vec<u8>) -> String {
        if matches!(op, "get_run" | "payload" | "index_row" | "export" | "pending") {
            self.say_pending = op == "pending";
            let read = self.read(op, req);
            return self.answer(read);
        }
        if op == "answer" {
            self.answered = req["answers"].as_array().into_iter().flatten().filter_map(|a| a["id"].as_str().map(String::from)).collect();
            if self.open.is_none() {
                self.owed = self.answered.clone();
            }
            return match self.open.take() {
                Some(open) => self.close(open, req),
                None => {
                    let done = self.change(op, req);
                    self.settle(done, input)
                }
            };
        }
        if self.open.is_some() {
            return self.answer(Err(Error::Parked));
        }
        let done = self.change(op, req);
        self.settle(done, input)
    }

    /// A read op's answer.
    #[inline(never)]
    fn read(&mut self, op: &str, req: &mut Value) -> Result<String> {
        let run = self.run.clone();
        match op {
            "get_run" => self.engine.get_run(&run).map(|view| to_json(&view)),
            "payload" => self.engine.get_payload(&run, req["seq"].as_f64().unwrap_or(0.0) as u64).map(|v| to_json(&v)),
            "index_row" => self.engine.index_row(&run).map(|row| to_json(&row)),
            "pending" => Ok("null".into()),
            _ => self.export(req),
        }
    }

    /// A change op: its result as JSON text.
    fn change(&mut self, op: &str, req: &mut Value) -> Result<String> {
        let run = self.run.clone();
        let nothing = |r: Result<()>| r.map(|_| "null".to_string());
        match op {
            "start" => {
                let given = req.get_mut("trace").map(Value::take).filter(|t| !t.is_null());
                let mut start: StartRequest = buffaflow_core::json::from_value(req["req"].take()).map_err(|e| Error::Invalid(format!("start: {e}")))?;
                if io::last_seq(&run)? == 0 {
                    // A start made again (it was open) keeps the trace it was first given: the request is the same,
                    // and the span id is new each time, which no journal has yet.
                    start.trace = child_trace(given.as_ref().or(start.trace.as_ref()), self.trace);
                }
                self.engine.start(start).map(|started| to_json(&started))
            }
            "signal" => {
                let signal: Signal = buffaflow_core::json::from_value(req["signal"].take()).map_err(|e| Error::Invalid(format!("signal: {e}")))?;
                nothing(self.engine.signal(&run, signal))
            }
            "cancel" => nothing(self.engine.cancel(&run, req["reason"].as_str().unwrap_or(""))),
            "wake" => nothing(self.engine.wake(&run)),
            "retry" => nothing(self.engine.retry_step(&run, text(req, "step")?, req.get("actor").cloned())),
            "reset" => nothing(self.engine.reset_to_node(&run, text(req, "node")?, req.get("actor").cloned())),
            "answer" => {
                // In the order their steps started: the order the needs were made in.
                let mut answers = Vec::new();
                for a in req["answers"].as_array_mut().into_iter().flatten() {
                    let id = a["id"].as_str().unwrap_or("");
                    let known = self.out.borrow().steps.iter().find(|s| id.strip_prefix('n').and_then(|n| n.parse().ok()) == Some(s.0)).cloned();
                    if let Some((n, step, run_seq)) = known {
                        answers.push((n, step, run_seq, a["result"].take()));
                    }
                }
                answers.sort_by_key(|a| a.0);
                if answers.is_empty() {
                    return Ok("null".into()); // every need it answers is gone: timed out, cancelled or reset
                }
                nothing(self.engine.answer_all(&run, answers.into_iter().map(|a| (a.1, a.2, a.3)).collect()))
            }
            _ => Err(Error::Invalid(format!("unknown op {op:?}"))),
        }
    }

    /// The end of a change op: done, or open with the needs it stopped for.
    fn settle(&mut self, done: Result<String>, request: Vec<u8>) -> String {
        let need = |out: &mut Out, need: Value| {
            out.next_need += 1;
            let id = format!("n{}", out.next_need);
            let mut need = need;
            need["id"] = id.clone().into();
            out.needs.insert(0, to_json(&need));
            id
        };
        let wanted = self.out.borrow_mut().want_shared.take();
        if let (Some((scope, workflow)), Err(_)) = (wanted, &done) {
            let mut out = self.out.borrow_mut();
            out.pinned = Some(out.last_now);
            let id = need(&mut out, json!({ "kind": "shared_state", "scope": scope, "workflow": workflow }));
            drop(out);
            self.open = Some(Open { request, limiter: vec![], shared: Some(id) });
            return self.answer(Ok(String::new()));
        }
        if matches!(done, Err(Error::Parked)) {
            let asked = self.engine.asked(&self.run);
            if !asked.is_empty() {
                let mut out = self.out.borrow_mut();
                let scope = out.scope.clone();
                // Listed before the steps' needs, in the order the types were first asked.
                let ids: Vec<(String, String)> = asked.iter().rev().map(|(ty, count)| (need(&mut out, json!({ "kind": "limiter", "scope": scope, "type": ty, "count": count })), ty.clone())).collect();
                drop(out);
                self.open = Some(Open { request, limiter: ids, shared: None });
                return self.answer(Ok(String::new()));
            }
        }
        // Finished, one way or the other: what was kept to make it again is let go.
        let mut out = self.out.borrow_mut();
        (out.pinned, out.shared) = (None, None);
        drop(out);
        self.answer(done)
    }

    /// An `answer` for an open op: all of its needs, or it stays open.
    #[inline(never)]
    fn close(&mut self, open: Open, req: &mut Value) -> String {
        let of = |req: &mut Value, id: &str| req["answers"].as_array_mut().into_iter().flatten().find(|a| a["id"] == id).map(|a| a["result"].take());
        if let Some(id) = &open.shared {
            let Some(fields) = of(req, id) else {
                self.open = Some(open);
                return self.answer(Err(Error::Parked));
            };
            self.out.borrow_mut().shared = Some(fields.as_object().cloned().unwrap_or_default());
            return self.again(open.request);
        }
        let mut grants = Vec::new();
        for (id, ty) in &open.limiter {
            let Some(got) = of(req, id) else {
                self.open = Some(open);
                return self.answer(Err(Error::Parked));
            };
            grants.push((ty.clone(), got["granted"].as_f64().unwrap_or(0.0) as u32, got["retryAt"].as_f64()));
        }
        match self.engine.grant(&self.run, &grants) {
            // Written as it was worked out. A start's result is its run; no other change op has one.
            Ok(true) => {
                let result = if buffaflow_core::json::from_slice::<Value>(&open.request).is_ok_and(|r| r["op"] == "start") { format!("{{\"run\":{},\"existing\":false}}", to_json(&self.run)) } else { "null".into() };
                self.settle(Ok(result), vec![])
            }
            Ok(false) => self.again(open.request),
            Err(e) => self.settle(Err(e), open.request),
        }
    }
    fn again(&mut self, request: Vec<u8>) -> String {
        let done = std::str::from_utf8(&request).map_err(|_| invalid("not UTF-8")).and_then(parse_js).and_then(|mut req| {
            let op = req["op"].as_str().unwrap_or("").to_string();
            self.change(&op, &mut req)
        });
        self.settle(done, request)
    }

    /// The JSONL of `export_journal`, a page of stored lines at a time.
    fn export(&mut self, req: &Value) -> Result<String> {
        let last = io::last_seq(&self.run)?;
        if last == 0 {
            return Err(Error::NotFound(format!("no run {}", self.run)));
        }
        let after = req["after"].as_f64().unwrap_or(0.0) as u64;
        let limit = (req["limit"].as_f64().unwrap_or(2000.0) as usize).max(1);
        let mut text = if after == 0 { to_json(&json!({ "format": JOURNAL_FORMAT, "run": self.run })) + "\n" } else { String::new() };
        let page = io::lines(&self.run, after, limit)?;
        let count = page.lines().count() as u64;
        if count > 0 {
            text.push_str(&page);
            text.push('\n');
        }
        // A journal has every seq from 1: a page's last is its first plus its length.
        let end = after + count;
        Ok(to_json(&json!({ "text": text, "last": end, "done": end >= last || count == 0 })))
    }

    /// The call's answer: the result (JSON text; empty: none, the op is open) or the error, and what the call left.
    fn answer(&mut self, result: Result<String>) -> String {
        let mut out = self.out.borrow_mut();
        let engine = &self.engine;
        let run = &self.run;
        if self.open.is_none() {
            // Not while open: an answer that is made again finds its needs by these.
            out.steps.retain(|(_, step, run_seq)| engine.in_flight(run, step, *run_seq));
        }
        // Written straight out as text: every call has one.
        let mut text = String::with_capacity(256 + out.needs.iter().map(|n| n.len() + 1).sum::<usize>());
        match &result {
            Ok(result) if !result.is_empty() => (text.push_str("{\"result\":"), text.push_str(result)),
            Ok(_) => ((), ()),
            Err(e) => (text.push_str("{\"error\":"), text.push_str(&to_json(&error_of(e)))),
        };
        text.push_str(if text.is_empty() { "{\"open\":" } else { ",\"open\":" });
        text.push_str(if self.open.is_some() { "true" } else { "false" });
        let needs = std::mem::take(&mut out.needs);
        for (i, need) in needs.iter().enumerate() {
            text.push_str(if i == 0 { ",\"needs\":[" } else { "," });
            text.push_str(need);
        }
        if !needs.is_empty() {
            text.push(']');
        }
        // `pending` only when the caller can't work it out: a need it knew of is gone without its answer (a step
        // timed out, cancelled or reset), or is still waiting after its answer; or it asked (the `pending` op); or
        // this is the handle's first answer.
        let waiting: Vec<String> = self.open.iter().flat_map(|o| o.shared.iter().chain(o.limiter.iter().map(|l| &l.0))).cloned().chain(out.steps.iter().map(|s| format!("n{}", s.0))).collect();
        if self.open.is_none() {
            self.owed.clear();
        }
        let waiting: Vec<String> = waiting.into_iter().filter(|id| !self.owed.contains(id)).collect();
        let answered = std::mem::take(&mut self.answered);
        let as_expected = self.known.iter().all(|id| waiting.contains(id) != answered.contains(id));
        let asked = std::mem::take(&mut self.say_pending) | std::mem::take(&mut self.fresh);
        if !as_expected || asked {
            text.push_str(",\"pending\":{\"needs\":[");
            for (i, id) in waiting.iter().enumerate() {
                text.push_str(if i == 0 { "\"" } else { ",\"" });
                text.push_str(id);
                text.push('"');
            }
            text.push_str("],\"held\":");
            let held: Vec<Value> = engine.held(run).into_iter().map(|(step, ty)| json!({ "step": step, "type": ty })).collect();
            text.push_str(&to_json(&held));
            text.push('}');
        }
        self.known = waiting;
        let mut effects = Obj::new();
        match out.timer.take() {
            Some(Some(at)) => effects.insert("timer".into(), json!({ "at": at })),
            Some(None) => effects.insert("timer".into(), json!({ "clear": true })),
            None => None,
        };
        for (key, list) in [("cancelJobs", std::mem::take(&mut out.cancels)), ("releases", std::mem::take(&mut out.releases)), ("sharedState", std::mem::take(&mut out.shared_writes))] {
            if !list.is_empty() {
                effects.insert(key.into(), list.into());
            }
        }
        if !effects.is_empty() {
            text.push_str(",\"effects\":");
            text.push_str(&to_json(&effects));
        }
        if let Some((from, to)) = out.appended.take() {
            text.push_str(&format!(",\"appended\":{{\"from\":{from},\"to\":{to}}}"));
        }
        text.push('}');
        text
    }
}
