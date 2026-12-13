//! The contract's JSON to and from the protos' JSON (proto/buffaflow/v1), as packages/core/src/wire.ts maps the
//! messages: what Connect clients send and read. Proto JSON leaves out a field at its default, writes enums by
//! name, times as RFC 3339, durations as seconds ("1.500s") and 64-bit integers as strings.
use crate::util::rfc3339;
use buffaflow_core::util::{date_parse, duration_ms, is_blob_ref, js_num};
use buffaflow_core::{Error, Obj, Result};
use buffaflow_core::json::{json, Map, Value};

fn invalid(message: String) -> Error {
    Error::Invalid(message)
}
/// camelCase, or the proto's own snake_case: proto JSON readers take both.
pub fn field<'a>(o: &'a Value, name: &str) -> Option<&'a Value> {
    let o = o.as_object()?;
    o.get(name).or_else(|| {
        let snake: String = name.chars().flat_map(|c| if c.is_ascii_uppercase() { vec!['_', c.to_ascii_lowercase()] } else { vec![c] }).collect();
        o.get(&snake)
    })
}
pub fn text<'a>(o: &'a Value, name: &str) -> &'a str {
    field(o, name).and_then(Value::as_str).unwrap_or("")
}
/// A number, or one written as a string (64-bit integers are).
pub fn number(o: &Value, name: &str) -> f64 {
    field(o, name).and_then(|v| v.as_f64().or_else(|| v.as_str()?.parse().ok())).unwrap_or(0.0)
}
fn truthy(o: &Value, name: &str) -> bool {
    field(o, name).and_then(Value::as_bool).unwrap_or(false)
}
fn list<'a>(o: &'a Value, name: &str) -> &'a [Value] {
    field(o, name).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}
fn is_default(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::Bool(b) => !b,
        Value::Number(n) => n.as_f64() == Some(0.0),
        Value::String(s) => s.is_empty(),
        Value::Array(a) => a.is_empty(),
        Value::Object(o) => o.is_empty(),
    }
}
/// Set a field unless it is at its default (proto JSON leaves those out).
fn put(o: &mut Obj, name: &str, v: impl Into<Value>) {
    let v = v.into();
    if !is_default(&v) {
        o.insert(name.into(), v);
    }
}
/// Copy fields that are named the same on both sides and aren't at their default.
fn copy(from: &Value, to: &mut Obj, names: &[&str]) {
    for name in names {
        if let Some(v) = field(from, name) {
            put(to, name, v.clone());
        }
    }
}

// ---------- times, durations, enums ----------

pub fn time_to(ms: f64) -> Value {
    rfc3339(ms).into()
}
pub fn time_from(v: Option<&Value>) -> Option<f64> {
    date_parse(v?.as_str()?)
}
/// "90s" -> "90s", "1.5s" -> "1.500s", "2m" -> "120s".
pub fn duration_to(v: &Value) -> Result<Value> {
    let ms = v.as_str().and_then(duration_ms).ok_or_else(|| invalid(format!("not a duration: {v}")))?;
    let (s, frac) = ((ms / 1000.0).trunc(), ms % 1000.0);
    Ok(if frac == 0.0 { format!("{s}s") } else { format!("{s}.{:03}s", frac.round()) }.into())
}
/// The largest unit that divides it evenly ("3d", "90s"); below a second, seconds with a fraction ("1.5s").
pub fn duration_from(v: &Value) -> Option<String> {
    let ms = (v.as_str()?.strip_suffix('s')?.parse::<f64>().ok()? * 1000.0).round();
    if ms != 0.0 {
        for (unit, size) in [("d", 86_400_000.0), ("h", 3_600_000.0), ("m", 60_000.0), ("s", 1000.0)] {
            if ms % size == 0.0 {
                return Some(format!("{}{unit}", js_num(ms / size)));
            }
        }
    }
    Some(format!("{}s", js_num(ms / 1000.0)))
}

type Names = (&'static str, &'static [&'static str]);
const RUN_STATUS: Names = ("RUN_STATUS_", &["", "running", "waiting", "done", "failed", "cancelled"]);
const STEP_STATUS: Names = ("STEP_STATUS_", &["", "not_run", "running", "waiting", "done", "failed", "timed_out", "cancelled", "skipped"]);
const WAIT_ON: Names = ("GRAPH_WAIT_ON_", &["", "answer", "event", "job", "time"]);
const NODE_KIND: Names = ("NODE_KIND_", &["", "event", "action", "value", "flow"]);
const NODE_EFFECT: Names = ("NODE_EFFECT_", &["", "reads", "changes"]);
const RESET_BY: Names = ("STEP_RESET_BY_", &["", "retry", "reset"]);

fn enum_to(names: Names, v: &str) -> Result<Value> {
    if v.is_empty() || !names.1.contains(&v) {
        return Err(invalid(format!("unknown {}: {v:?}", names.0.trim_end_matches('_').to_lowercase().replace('_', " "))));
    }
    Ok(format!("{}{}", names.0, v.to_uppercase()).into())
}
/// By name ("RUN_STATUS_DONE") or by number.
fn enum_from(names: Names, v: Option<&Value>) -> Option<&'static str> {
    match v? {
        Value::String(s) => names.1.iter().copied().find(|n| !n.is_empty() && s.strip_prefix(names.0).is_some_and(|rest| rest.eq_ignore_ascii_case(n))),
        Value::Number(n) => names.1.get(n.as_u64()? as usize).copied().filter(|n| !n.is_empty()),
        _ => None,
    }
}
pub fn run_status_from(v: &Value) -> Result<&'static str> {
    enum_from(RUN_STATUS, Some(v)).ok_or_else(|| invalid(format!("unknown run status: {v}")))
}

// ---------- graph ----------

fn port_to(p: &Value) -> Value {
    let mut o = Obj::new();
    copy(p, &mut o, &["name", "execution", "type", "required", "description"]);
    let choice = |c: &Value| {
        let mut o = Obj::new();
        copy(c, &mut o, &["value", "label", "detail"]);
        if let Some(at) = c.get("at").and_then(Value::as_f64) {
            o.insert("at".into(), time_to(at));
        }
        if let Some(f) = c.get("for").filter(|f| f.is_object()) {
            let mut on = Obj::new();
            copy(f, &mut on, &["port", "value"]);
            o.insert("for".into(), on.into());
        }
        Value::Object(o)
    };
    put(&mut o, "choices", list(p, "choices").iter().map(choice).collect::<Vec<_>>());
    put(&mut o, "fields", list(p, "fields").iter().map(port_to).collect::<Vec<_>>());
    let fields_for = |f: &Value| json!({ "for": f.get("for").map(|on| json!({ "port": text(on, "port"), "value": text(on, "value") })).unwrap_or_else(|| json!({ "port": "", "value": "" })), "fields": list(f, "fields").iter().map(port_to).collect::<Vec<_>>() });
    put(&mut o, "fieldsFor", list(p, "fieldsFor").iter().map(fields_for).collect::<Vec<_>>());
    o.into()
}
fn port_from(p: &Value) -> Value {
    let mut o = Obj::new();
    o.insert("name".into(), text(p, "name").into());
    copy(p, &mut o, &["execution", "type", "required", "description"]);
    let choice = |c: &Value| {
        let mut o = Obj::new();
        o.insert("value".into(), text(c, "value").into());
        o.insert("label".into(), text(c, "label").into());
        copy(c, &mut o, &["detail"]);
        if let Some(at) = time_from(field(c, "at")) {
            o.insert("at".into(), at.into());
        }
        if let Some(f) = field(c, "for").filter(|f| f.is_object()) {
            o.insert("for".into(), json!({ "port": text(f, "port"), "value": text(f, "value") }));
        }
        Value::Object(o)
    };
    put(&mut o, "choices", list(p, "choices").iter().map(choice).collect::<Vec<_>>());
    put(&mut o, "fields", list(p, "fields").iter().map(port_from).collect::<Vec<_>>());
    let fields_for = |f: &Value| json!({ "for": field(f, "for").map(|on| json!({ "port": text(on, "port"), "value": text(on, "value") })).unwrap_or_else(|| json!({ "port": "", "value": "" })), "fields": list(f, "fields").iter().map(port_from).collect::<Vec<_>>() });
    put(&mut o, "fieldsFor", list(p, "fieldsFor").iter().map(fields_for).collect::<Vec<_>>());
    o.into()
}
fn retry_to(r: &Value) -> Result<Value> {
    let mut o = Obj::new();
    copy(r, &mut o, &["maxAttempts", "backoff"]);
    for key in ["initialInterval", "maxInterval"] {
        if let Some(d) = r.get(key) {
            o.insert(key.into(), duration_to(d)?);
        }
    }
    Ok(o.into())
}
fn retry_from(r: &Value) -> Value {
    let mut o = Obj::new();
    o.insert("maxAttempts".into(), field(r, "maxAttempts").cloned().unwrap_or(json!(0)));
    if let Some(d) = field(r, "initialInterval").and_then(duration_from) {
        o.insert("initialInterval".into(), d.into());
    }
    copy(r, &mut o, &["backoff"]);
    if let Some(d) = field(r, "maxInterval").and_then(duration_from) {
        o.insert("maxInterval".into(), d.into());
    }
    o.into()
}
pub fn node_to(n: &Value) -> Result<Value> {
    let mut o = Obj::new();
    copy(n, &mut o, &["id", "type", "values"]);
    put(&mut o, "refInputs", n.get("refInputs").and_then(Value::as_array).map_or(vec![], |l| l.iter().map(port_to).collect()));
    copy(n, &mut o, &["label"]);
    if let Some(at) = n.get("at").filter(|at| at.is_object()) {
        let mut point = Obj::new();
        put(&mut point, "x", at["x"].as_f64().unwrap_or(0.0).round() as i64);
        put(&mut point, "y", at["y"].as_f64().unwrap_or(0.0).round() as i64);
        o.insert("at".into(), point.into());
    }
    if let Some(retry) = n.get("retry").filter(|r| r.is_object()) {
        o.insert("retry".into(), retry_to(retry)?);
    }
    if let Some(timeout) = n.get("timeout") {
        o.insert("timeout".into(), duration_to(timeout)?);
    }
    Ok(o.into())
}
fn node_from(n: &Value) -> Value {
    let mut o = Obj::new();
    o.insert("id".into(), text(n, "id").into());
    o.insert("type".into(), text(n, "type").into());
    copy(n, &mut o, &["values"]);
    put(&mut o, "refInputs", list(n, "refInputs").iter().map(port_from).collect::<Vec<_>>());
    copy(n, &mut o, &["label"]);
    if let Some(at) = field(n, "at").filter(|at| at.is_object()) {
        o.insert("at".into(), json!({ "x": number(at, "x"), "y": number(at, "y") }));
    }
    if let Some(d) = field(n, "timeout").and_then(duration_from) {
        o.insert("timeout".into(), d.into());
    }
    if let Some(r) = field(n, "retry").filter(|r| r.is_object()) {
        o.insert("retry".into(), retry_from(r));
    }
    o.into()
}
fn wire_to(w: &Value) -> Value {
    let mut o = Obj::new();
    for end in ["from", "to"] {
        let mut r = Obj::new();
        copy(&w[end], &mut r, &["node", "port"]);
        o.insert(end.into(), r.into());
    }
    copy(w, &mut o, &["side"]);
    if let Some(default) = w.get("default") {
        o.insert("default".into(), default.clone());
    }
    o.into()
}
fn wire_from(w: &Value) -> Value {
    let end = |name: &str| json!({ "node": field(w, name).map_or("", |e| text(e, "node")), "port": field(w, name).map_or("", |e| text(e, "port")) });
    let mut o = Obj::new();
    o.insert("from".into(), end("from"));
    o.insert("to".into(), end("to"));
    copy(w, &mut o, &["side"]);
    if let Some(default) = field(w, "default") {
        o.insert("default".into(), default.clone());
    }
    o.into()
}
fn state_field(f: &Value) -> Value {
    let mut o = Obj::new();
    o.insert("name".into(), text(f, "name").into());
    o.insert("type".into(), text(f, "type").into());
    if let Some(default) = field(f, "default") {
        o.insert("default".into(), default.clone());
    }
    // The contract spells the scope as the proto's enum name.
    if matches!(field(f, "scope"), Some(Value::String(s)) if s == "GRAPH_STATE_SCOPE_EVERY_RUN") || field(f, "scope").and_then(Value::as_u64) == Some(1) {
        o.insert("scope".into(), "GRAPH_STATE_SCOPE_EVERY_RUN".into());
    }
    o.into()
}
pub fn graph_to(g: &Value) -> Result<Value> {
    let mut o = Obj::new();
    put(&mut o, "nodes", list(g, "nodes").iter().map(node_to).collect::<Result<Vec<_>>>()?);
    put(&mut o, "wires", list(g, "wires").iter().map(wire_to).collect::<Vec<_>>());
    put(&mut o, "state", list(g, "state").iter().map(state_field).collect::<Vec<_>>());
    copy(g, &mut o, &["version"]);
    Ok(o.into())
}
pub fn graph_from(g: &Value) -> Value {
    let mut o = Obj::new();
    o.insert("nodes".into(), list(g, "nodes").iter().map(node_from).collect());
    o.insert("wires".into(), list(g, "wires").iter().map(wire_from).collect());
    o.insert("version".into(), text(g, "version").into());
    put(&mut o, "state", list(g, "state").iter().map(state_field).collect::<Vec<_>>());
    o.into()
}

/// A NodeTypeInfo (the contract's JSON) as a NodeType message.
pub fn node_type_to(t: &Value) -> Result<Value> {
    let mut o = Obj::new();
    copy(t, &mut o, &["name"]);
    o.insert("kind".into(), enum_to(NODE_KIND, text(t, "kind"))?);
    put(&mut o, "inputs", list(t, "inputs").iter().map(port_to).collect::<Vec<_>>());
    put(&mut o, "outputs", list(t, "outputs").iter().map(port_to).collect::<Vec<_>>());
    let mut may_wait = Vec::new();
    for w in list(t, "mayWait") {
        let mut m = Obj::new();
        m.insert("on".into(), enum_to(WAIT_ON, text(w, "on"))?);
        if let Some(timeout) = w.get("timeout") {
            m.insert("timeout".into(), duration_to(timeout)?);
        }
        may_wait.push(Value::Object(m));
    }
    put(&mut o, "mayWait", may_wait);
    copy(t, &mut o, &["title", "description"]);
    if let Some(timeout) = t.get("timeout") {
        o.insert("timeout".into(), duration_to(timeout)?);
    }
    copy(t, &mut o, &["version"]);
    if !text(t, "effect").is_empty() {
        o.insert("effect".into(), enum_to(NODE_EFFECT, text(t, "effect"))?);
    }
    copy(t, &mut o, &["group", "contained", "resource"]);
    Ok(o.into())
}
pub fn node_type_from(t: &Value) -> Result<Value> {
    let mut o = Obj::new();
    o.insert("name".into(), text(t, "name").into());
    o.insert("kind".into(), enum_from(NODE_KIND, field(t, "kind")).ok_or_else(|| invalid(format!("unknown node kind in type {}", text(t, "name"))))?.into());
    o.insert("inputs".into(), list(t, "inputs").iter().map(port_from).collect());
    o.insert("outputs".into(), list(t, "outputs").iter().map(port_from).collect());
    if let Some(d) = field(t, "timeout").and_then(duration_from) {
        o.insert("timeout".into(), d.into());
    }
    copy(t, &mut o, &["version", "title", "description"]);
    let may_wait: Vec<Value> = list(t, "mayWait")
        .iter()
        .filter_map(|w| {
            let mut m = Obj::new();
            m.insert("on".into(), enum_from(WAIT_ON, field(w, "on"))?.into());
            if let Some(d) = field(w, "timeout").and_then(duration_from) {
                m.insert("timeout".into(), d.into());
            }
            Some(Value::Object(m))
        })
        .collect();
    put(&mut o, "mayWait", may_wait);
    if let Some(effect) = enum_from(NODE_EFFECT, field(t, "effect")) {
        o.insert("effect".into(), effect.into());
    }
    copy(t, &mut o, &["group", "contained", "resource"]);
    Ok(o.into())
}

// ---------- signals, waits, payloads ----------

pub fn signal_to(s: &Value) -> Value {
    let mut o = Obj::new();
    copy(s, &mut o, &["id", "name"]);
    if let Some(payload) = s.get("payload") {
        o.insert("payload".into(), payload.clone());
    }
    o.into()
}
pub fn wait_to(w: &Value) -> Result<Value> {
    let mut o = Obj::new();
    o.insert("on".into(), enum_to(WAIT_ON, text(w, "on"))?);
    if let Some(m) = w.get("match").filter(|m| m.is_object()) {
        let mut matching = Obj::new();
        copy(m, &mut matching, &["name", "where"]);
        o.insert("match".into(), matching.into());
    }
    if let Some(timeout) = w.get("timeout") {
        o.insert("timeout".into(), duration_to(timeout)?);
    }
    if let Some(until) = w.get("until").and_then(Value::as_f64) {
        o.insert("until".into(), time_to(until));
    }
    copy(w, &mut o, &["job"]);
    Ok(o.into())
}
pub fn wait_from(w: &Value) -> Result<Value> {
    let mut o = Obj::new();
    o.insert("on".into(), enum_from(WAIT_ON, field(w, "on")).ok_or_else(|| invalid("unknown wait".into()))?.into());
    if let Some(m) = field(w, "match").filter(|m| m.is_object()) {
        let mut matching = Obj::new();
        matching.insert("name".into(), text(m, "name").into());
        copy(m, &mut matching, &["where"]);
        o.insert("match".into(), matching.into());
    }
    if let Some(d) = field(w, "timeout").and_then(duration_from) {
        o.insert("timeout".into(), d.into());
    }
    if let Some(until) = time_from(field(w, "until")) {
        o.insert("until".into(), until.into());
    }
    copy(w, &mut o, &["job"]);
    Ok(o.into())
}
fn payload_to(v: &Value) -> Value {
    if is_blob_ref(v) {
        json!({ "blob": { "blob": v["blob"], "bytes": js_num(v["bytes"].as_f64().unwrap_or(0.0)) } })
    } else {
        json!({ "value": v })
    }
}

fn payload_from(p: Option<&Value>) -> Value {
    match p {
        Some(p) if field(p, "blob").is_some() => {
            let b = &p["blob"];
            json!({ "blob": text(b, "blob"), "bytes": number(b, "bytes") })
        }
        Some(p) => field(p, "value").cloned().unwrap_or(Value::Null),
        None => Value::Null,
    }
}
fn signal_from(s: Option<&Value>) -> Value {
    let s = s.unwrap_or(&Value::Null);
    let mut o = Obj::new();
    o.insert("id".into(), text(s, "id").into());
    o.insert("name".into(), text(s, "name").into());
    if let Some(payload) = field(s, "payload") {
        o.insert("payload".into(), payload.clone());
    }
    o.into()
}

// ---------- the journal ----------

/// A format-1 entry (the contract's JSON, as a journal line has it) as a JournalEntry message.
pub fn entry_to(e: &Value) -> Result<Value> {
    let mut b = Obj::new();
    let time = |key: &str| e.get(key).and_then(Value::as_f64).map(time_to);
    let next = || e.get("next").cloned().unwrap_or(json!([]));
    let case = match text(e, "type") {
        "run_started" => {
            copy(e, &mut b, &["format", "run", "scope", "workflow", "trace"]);
            b.insert("graph".into(), graph_to(&e["graph"])?);
            b.insert("input".into(), payload_to(&e["input"]));
            copy(e, &mut b, &["startKey"]);
            if let Some(actor) = e.get("actor") {
                b.insert("actor".into(), actor.clone());
            }
            copy(e, &mut b, &["nodeTypes"]);
            "runStarted"
        }
        "step_started" => {
            copy(e, &mut b, &["step", "node"]);
            b.insert("input".into(), payload_to(&e["input"]));
            copy(e, &mut b, &["key", "attempt"]);
            "stepStarted"
        }
        "step_done" => {
            copy(e, &mut b, &["step"]);
            b.insert("outputs".into(), payload_to(&e["outputs"]));
            copy(e, &mut b, &["port", "next"]);
            "stepDone"
        }
        "step_waiting" => {
            copy(e, &mut b, &["step"]);
            b.insert("wait".into(), wait_to(&e["wait"])?);
            if let Some(deadline) = time("deadline") {
                b.insert("deadline".into(), deadline);
            }
            "stepWaiting"
        }
        "step_failed" => {
            copy(e, &mut b, &["step", "attempt", "message"]);
            let then = &e["then"];
            if let Some(at) = then.get("retryAt").and_then(Value::as_f64) {
                b.insert("retryAt".into(), time_to(at));
            } else if then.get("port").is_some() {
                let mut port = Obj::new();
                put(&mut port, "next", then.get("next").cloned().unwrap_or(json!([])));
                b.insert("failedPort".into(), port.into());
            } else {
                b.insert(if then.get("ask").is_some() { "ask" } else { "runFails" }.into(), json!({}));
            }
            "stepFailed"
        }
        "signal_received" => {
            b.insert("signal".into(), signal_to(&e["signal"]));
            "signalReceived"
        }
        "signal_taken" => {
            copy(e, &mut b, &["signalId", "step"]);
            "signalTaken"
        }
        "step_timed_out" => {
            copy(e, &mut b, &["step", "port"]);
            put(&mut b, "next", next());
            "stepTimedOut"
        }
        "job_cancel_requested" => {
            copy(e, &mut b, &["step", "job"]);
            "jobCancelRequested"
        }
        "step_reset" => {
            copy(e, &mut b, &["step"]);
            b.insert("by".into(), enum_to(RESET_BY, text(e, "by"))?);
            if let Some(actor) = e.get("actor") {
                b.insert("actor".into(), actor.clone());
            }
            "stepReset"
        }
        "state_set" => {
            copy(e, &mut b, &["field"]);
            b.insert("value".into(), payload_to(&e["value"]));
            "stateSet"
        }
        "run_ended" => {
            b.insert("status".into(), enum_to(RUN_STATUS, text(e, "status"))?);
            copy(e, &mut b, &["code", "reason", "outputs"]);
            "runEnded"
        }
        other => return Err(invalid(format!("unknown journal entry: {other:?}"))),
    };
    let mut o = Obj::new();
    copy(e, &mut o, &["seq"]);
    if let Some(at) = time("at") {
        o.insert("at".into(), at);
    }
    o.insert(case.into(), b.into());
    Ok(o.into())
}

/// A JournalEntry message as a format-1 entry, keys in the engine's order (wire.ts's journalEntryFromProto): what a
/// client of a host reads back as the journal line the engine wrote.
pub fn entry_from(m: &Value) -> Result<Value> {
    let mut e = Obj::new();
    e.insert("seq".into(), number(m, "seq").into());
    e.insert("at".into(), time_from(field(m, "at")).unwrap_or(0.0).into());
    let strs = |e: &mut Obj, b: &Value, names: &[&str]| {
        for name in names {
            e.insert((*name).into(), text(b, name).into());
        }
    };
    let next = |b: &Value| Value::from(list(b, "next").to_vec());
    let cases = ["runStarted", "stepStarted", "stepDone", "stepWaiting", "stepFailed", "signalReceived", "signalTaken", "stepTimedOut", "jobCancelRequested", "stepReset", "stateSet", "runEnded"];
    let Some((case, b)) = cases.iter().find_map(|c| field(m, c).map(|b| (*c, b))) else { return Err(invalid("a journal entry with nothing in it".into())) };
    match case {
        "runStarted" => {
            e.insert("type".into(), "run_started".into());
            e.insert("format".into(), number(b, "format").into());
            strs(&mut e, b, &["run", "scope"]);
            copy(b, &mut e, &["workflow", "trace"]);
            e.insert("graph".into(), graph_from(field(b, "graph").unwrap_or(&Value::Null)));
            e.insert("input".into(), payload_from(field(b, "input")));
            copy(b, &mut e, &["startKey", "actor"]);
            e.insert("nodeTypes".into(), field(b, "nodeTypes").cloned().unwrap_or(json!({})));
        }
        "stepStarted" => {
            e.insert("type".into(), "step_started".into());
            strs(&mut e, b, &["step", "node"]);
            e.insert("input".into(), payload_from(field(b, "input")));
            strs(&mut e, b, &["key"]);
            e.insert("attempt".into(), number(b, "attempt").into());
        }
        "stepDone" => {
            e.insert("type".into(), "step_done".into());
            strs(&mut e, b, &["step"]);
            e.insert("outputs".into(), payload_from(field(b, "outputs")));
            strs(&mut e, b, &["port"]);
            e.insert("next".into(), next(b));
        }
        "stepWaiting" => {
            e.insert("type".into(), "step_waiting".into());
            strs(&mut e, b, &["step"]);
            e.insert("wait".into(), wait_from(field(b, "wait").ok_or_else(|| invalid("step_waiting without a wait".into()))?)?);
            e.insert("deadline".into(), time_from(field(b, "deadline")).map_or(Value::Null, Value::from));
        }
        "stepFailed" => {
            e.insert("type".into(), "step_failed".into());
            strs(&mut e, b, &["step"]);
            e.insert("attempt".into(), number(b, "attempt").into());
            strs(&mut e, b, &["message"]);
            let then = if let Some(at) = time_from(field(b, "retryAt")) {
                json!({ "retryAt": at })
            } else if let Some(port) = field(b, "failedPort") {
                json!({ "port": "failed", "next": next(port) })
            } else if field(b, "ask").is_some() {
                json!({ "ask": true })
            } else {
                json!({ "runFails": true })
            };
            e.insert("then".into(), then);
        }
        "signalReceived" => {
            e.insert("type".into(), "signal_received".into());
            e.insert("signal".into(), signal_from(field(b, "signal")));
        }
        "signalTaken" => {
            e.insert("type".into(), "signal_taken".into());
            strs(&mut e, b, &["signalId", "step"]);
        }
        "stepTimedOut" => {
            e.insert("type".into(), "step_timed_out".into());
            strs(&mut e, b, &["step"]);
            e.insert("port".into(), if text(b, "port").is_empty() { Value::Null } else { "timeout".into() });
            e.insert("next".into(), next(b));
        }
        "jobCancelRequested" => {
            e.insert("type".into(), "job_cancel_requested".into());
            strs(&mut e, b, &["step", "job"]);
        }
        "stepReset" => {
            e.insert("type".into(), "step_reset".into());
            strs(&mut e, b, &["step"]);
            e.insert("by".into(), enum_from(RESET_BY, field(b, "by")).ok_or_else(|| invalid("unknown step reset".into()))?.into());
            copy(b, &mut e, &["actor"]);
        }
        "stateSet" => {
            e.insert("type".into(), "state_set".into());
            strs(&mut e, b, &["field"]);
            e.insert("value".into(), payload_from(field(b, "value")));
        }
        _ => {
            e.insert("type".into(), "run_ended".into());
            e.insert("status".into(), run_status_from(field(b, "status").unwrap_or(&Value::Null))?.into());
            copy(b, &mut e, &["reason", "outputs", "code"]);
        }
    }
    Ok(e.into())
}

// ---------- the engine's calls ----------

/// A StartRunRequest as the contract's StartRequest JSON (scope "" when the caller gave none).
pub fn start_from(m: &Value) -> Value {
    let mut o = Obj::new();
    o.insert("scope".into(), text(m, "scope").into());
    o.insert("graph".into(), graph_from(field(m, "graph").unwrap_or(&Value::Null)));
    copy(m, &mut o, &["workflow"]);
    if let Some(input) = field(m, "input") {
        o.insert("input".into(), input.clone());
    }
    copy(m, &mut o, &["startKey"]);
    if let Some(actor) = field(m, "actor") {
        o.insert("actor".into(), actor.clone());
    }
    o.into()
}
/// A ListRunsRequest as the contract's ListRunsQuery JSON.
pub fn list_runs_from(m: &Value) -> Result<Value> {
    let mut o = Obj::new();
    copy(m, &mut o, &["scope", "workflow"]);
    put(&mut o, "status", list(m, "status").iter().map(|s| run_status_from(s).map(Value::from)).collect::<Result<Vec<_>>>()?);
    // started_before, else its old name
    if let Some(before) = time_from(field(m, "startedBefore").or_else(|| field(m, "before"))) {
        o.insert("before".into(), before.into());
    }
    copy(m, &mut o, &["limit", "cursor", "failedFirst"]);
    // RUN_ORDER_WAITING (or 1); unspecified is newest started first
    match field(m, "order") {
        None => {}
        Some(v) if v == "RUN_ORDER_UNSPECIFIED" || v.as_u64() == Some(0) => {}
        Some(v) if v == "RUN_ORDER_WAITING" || v.as_u64() == Some(1) => _ = o.insert("order".into(), "waiting".into()),
        Some(v) => return Err(invalid(format!("unknown run order: {v}"))),
    }
    put(&mut o, "waitingOn", list(m, "waitingOn").iter().map(|on| enum_from(WAIT_ON, Some(on)).map(Value::from).ok_or_else(|| invalid(format!("unknown wait: {on}")))).collect::<Result<Vec<_>>>()?);
    Ok(o.into())
}
pub fn index_row_to(r: &Value) -> Result<Value> {
    let mut o = Obj::new();
    copy(r, &mut o, &["run", "scope", "workflow", "graphVersion"]);
    o.insert("status".into(), enum_to(RUN_STATUS, text(r, "status"))?);
    for key in ["startedAt", "updatedAt", "endedAt"] {
        if let Some(at) = r.get(key).and_then(Value::as_f64) {
            o.insert(key.into(), time_to(at));
        }
    }
    copy(r, &mut o, &["summary", "steps"]);
    if let Some(at) = r.get("deadline").and_then(Value::as_f64) {
        o.insert("deadline".into(), time_to(at));
    }
    if let Some(on) = r.get("waitingOn").and_then(Value::as_str) {
        o.insert("waitingOn".into(), enum_to(WAIT_ON, on)?);
    }
    Ok(o.into())
}
fn step_view_to(s: &Value) -> Result<Value> {
    let mut o = Obj::new();
    copy(s, &mut o, &["step", "node"]);
    o.insert("status".into(), enum_to(STEP_STATUS, text(s, "status"))?);
    copy(s, &mut o, &["attempts"]);
    for key in ["startedAt", "endedAt"] {
        if let Some(at) = s.get(key).and_then(Value::as_f64) {
            o.insert(key.into(), time_to(at));
        }
    }
    copy(s, &mut o, &["firstSeq", "lastSeq"]);
    if let Some(wait) = s.get("waitingOn").filter(|w| w.is_object()) {
        o.insert("waitingOn".into(), wait_to(wait)?);
    }
    if let Some(deadline) = s.get("deadline").and_then(Value::as_f64) {
        o.insert("deadline".into(), time_to(deadline));
    }
    copy(s, &mut o, &["error"]);
    // An optional field: 0 items is said.
    if let Some(items) = s.get("items") {
        o.insert("items".into(), items.clone());
    }
    Ok(o.into())
}
/// A RunView (the contract's JSON) as the RunView message.
pub fn run_view_to(v: &Value) -> Result<Value> {
    let mut o = Obj::new();
    o.insert("index".into(), index_row_to(&v["index"])?);
    o.insert("graph".into(), graph_to(&v["graph"])?);
    o.insert("input".into(), v.get("input").cloned().unwrap_or(Value::Null));
    put(&mut o, "steps", list(v, "steps").iter().map(step_view_to).collect::<Result<Vec<_>>>()?);
    copy(v, &mut o, &["outputs", "lastSeq"]);
    Ok(o.into())
}
/// A RunIndexRow message as the contract's JSON (wire.ts's runIndexRowFromProto), keys in the engine's order.
pub fn index_row_from(m: &Value) -> Result<Value> {
    let mut o = Obj::new();
    for key in ["run", "scope", "workflow", "graphVersion"] {
        o.insert(key.into(), text(m, key).into());
    }
    o.insert("status".into(), run_status_from(field(m, "status").unwrap_or(&Value::Null))?.into());
    o.insert("startedAt".into(), time_from(field(m, "startedAt")).unwrap_or(0.0).into());
    o.insert("updatedAt".into(), time_from(field(m, "updatedAt")).unwrap_or(0.0).into());
    if let Some(at) = time_from(field(m, "endedAt")) {
        o.insert("endedAt".into(), at.into());
    }
    copy(m, &mut o, &["summary"]);
    if let Some(at) = time_from(field(m, "deadline")) {
        o.insert("deadline".into(), at.into());
    }
    if let Some(on) = enum_from(WAIT_ON, field(m, "waitingOn")) {
        o.insert("waitingOn".into(), on.into());
    }
    o.insert("steps".into(), number(m, "steps").into());
    Ok(o.into())
}
/// As the engine builds it: a step with a wait has a deadline, null when it has none.
fn step_view_from(m: &Value) -> Result<Value> {
    let mut o = Obj::new();
    o.insert("step".into(), text(m, "step").into());
    o.insert("node".into(), text(m, "node").into());
    o.insert("status".into(), enum_from(STEP_STATUS, field(m, "status")).ok_or_else(|| invalid(format!("unknown step status: {}", text(m, "status"))))?.into());
    o.insert("attempts".into(), number(m, "attempts").into());
    for key in ["startedAt", "endedAt"] {
        if let Some(at) = time_from(field(m, key)) {
            o.insert(key.into(), at.into());
        }
    }
    copy(m, &mut o, &["firstSeq", "lastSeq"]);
    let deadline = time_from(field(m, "deadline"));
    if let Some(wait) = field(m, "waitingOn") {
        o.insert("waitingOn".into(), wait_from(wait)?);
        o.insert("deadline".into(), deadline.map_or(Value::Null, Value::from));
    } else if let Some(at) = deadline {
        o.insert("deadline".into(), at.into());
    }
    copy(m, &mut o, &["error"]);
    if let Some(items) = field(m, "items") {
        o.insert("items".into(), items.clone());
    }
    Ok(o.into())
}
/// A RunView message as the contract's JSON.
pub fn run_view_from(m: &Value) -> Result<Value> {
    let mut o = Obj::new();
    o.insert("index".into(), index_row_from(field(m, "index").ok_or_else(|| invalid("a run without its index row".into()))?)?);
    o.insert("graph".into(), graph_from(field(m, "graph").unwrap_or(&Value::Null)));
    o.insert("input".into(), field(m, "input").cloned().unwrap_or(Value::Null));
    o.insert("steps".into(), list(m, "steps").iter().map(step_view_from).collect::<Result<Vec<_>>>()?.into());
    copy(m, &mut o, &["outputs"]);
    o.insert("lastSeq".into(), number(m, "lastSeq").into());
    Ok(o.into())
}
pub fn problem_to(p: &Value) -> Value {
    let mut o = Obj::new();
    copy(p, &mut o, &["node", "port", "wire", "message"]);
    o.insert("severity".into(), if text(p, "severity") == "error" { "GRAPH_PROBLEM_SEVERITY_ERROR" } else { "GRAPH_PROBLEM_SEVERITY_WARNING" }.into());
    o.into()
}

// ---------- the host's calls ----------

/// A StepRequest (the contract's JSON) as a RunStepRequest message.
pub fn step_request_to(r: &Value) -> Result<Value> {
    let mut o = Obj::new();
    copy(r, &mut o, &["run", "step"]);
    o.insert("node".into(), node_to(&r["node"])?);
    copy(r, &mut o, &["input", "key", "attempt"]);
    if let Some(deadline) = r.get("deadline").and_then(Value::as_f64) {
        o.insert("deadline".into(), time_to(deadline));
    }
    copy(r, &mut o, &["scope"]);
    if let Some(actor) = r.get("actor") {
        o.insert("actor".into(), actor.clone());
    }
    match r.get("resume") {
        Some(resume) if resume.get("signal").is_some() => _ = o.insert("signal".into(), signal_to(&resume["signal"])),
        Some(_) => _ = o.insert("timedOut".into(), json!({})),
        None => {}
    }
    Ok(o.into())
}
/// A RunStepResponse message as a StepResult (the contract's JSON).
pub fn step_result_from(m: &Value) -> Result<Value> {
    if let Some(done) = field(m, "done") {
        let mut o = Map::new();
        copy(done, &mut o, &["outputs", "port"]);
        return Ok(json!({ "done": o }));
    }
    if let Some(wait) = field(m, "wait") {
        return Ok(json!({ "wait": wait_from(wait)? }));
    }
    if let Some(failed) = field(m, "failed") {
        let mut o = Map::new();
        o.insert("message".into(), text(failed, "message").into());
        if let Some(retryable) = field(failed, "retryable").filter(|r| r.is_boolean()) {
            o.insert("retryable".into(), retryable.clone());
        }
        if truthy(failed, "unknownOutcome") {
            o.insert("unknownOutcome".into(), true.into());
        }
        return Ok(json!({ "failed": o }));
    }
    Err(invalid("a step result is done, wait or failed".into()))
}
