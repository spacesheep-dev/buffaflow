//! `{{ node.port }}` refs in a node's text values. A ref reads another node's output: the node has a ref input named
//! "node.port" (`refInputs`) and a data wire from node.port into it, and the text keeps `{{ node.port }}`, which the
//! engine fills from that input (docs/semantics.md, 4). A port of packages/core/src/refs.ts: what `check_graph` and
//! `compile` both ask. Keeping ref inputs in step with the text as it's typed (syncRefInputs) is the editor's, in TS.
use crate::engine::placeholder;
use crate::plan::{valid_id, STATE_NODE};
use crate::util::to_json;
use crate::json::Value;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Ref<'a> {
    /// "find.record": the ref input's name. A ref in text may go on with a path into its value: `{{ find.record.title }}`.
    pub name: &'a str,
    pub node: &'a str,
    pub port: &'a str,
}

/// What JS's `\s` takes as a space.
fn js_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// node.port, then a path: the first dot after the node ends the port (a port name has no dot).
fn node_port_path(text: &str) -> Option<(Ref<'_>, Option<&str>)> {
    let (node, rest) = text.split_once('.')?;
    let (port, path) = rest.split_once('.').map_or((rest, None), |(port, path)| (port, Some(path)));
    let ok = valid_id(node) && !port.is_empty() && path != Some("") && !rest.chars().any(js_space);
    ok.then(|| (Ref { name: &text[..node.len() + 1 + port.len()], node, port }, path))
}

/// A ref input's name split into node and port; None when it isn't node.port (no path: that stays in the text).
pub fn parse_ref(name: &str) -> Option<Ref<'_>> {
    node_port_path(name).filter(|r| r.1.is_none()).map(|r| r.0)
}

/// The node.port refs in a node's text values, each port once, in order. A value's texts are its own, or those at
/// any depth of an object or list (the engine fills them all); keys aren't read.
pub fn refs_in(node: &Value) -> Vec<Ref<'_>> {
    fn walk<'a>(v: &'a Value, out: &mut Vec<Ref<'a>>) {
        let text = match v {
            Value::String(text) => text.as_str(),
            Value::Array(a) => return a.iter().for_each(|x| walk(x, out)),
            Value::Object(o) => return o.values().for_each(|x| walk(x, out)),
            _ => return,
        };
        let mut rest = text;
        while let Some(at) = rest.find("{{") {
            rest = &rest[at..];
            let Some((name, len)) = placeholder(rest) else {
                rest = &rest[1..];
                continue;
            };
            if let Some((r, _)) = node_port_path(name).filter(|(r, _)| !out.iter().any(|o| o.name == r.name)) {
                out.push(r);
            }
            rest = &rest[len..];
        }
    }
    let mut out: Vec<Ref> = Vec::new();
    match node.get("values") {
        Some(v @ (Value::Object(_) | Value::Array(_))) => walk(v, &mut out),
        _ => {}
    }
    out
}

/// A node's ref input called `port`, as far as the graph's JSON gives one: (starts the node, its type).
pub fn ref_input<'a>(node: &'a Value, port: &str) -> Option<(bool, Option<&'a str>)> {
    let spec = node.get("refInputs")?.as_array()?.iter().find(|p| p.get("name").and_then(Value::as_str) == Some(port))?;
    let execution = !matches!(spec.get("execution"), None | Some(Value::Null | Value::Bool(false))) && spec["execution"] != "" && spec["execution"].as_f64() != Some(0.0);
    Some((execution, spec.get("type").and_then(Value::as_str)))
}

/// `to` can be reached from `from` over execution wires: `from` has run by the time `to` starts.
pub fn runs_before<I: IntoIterator<Item = usize>>(from: usize, to: usize, count: usize, next: impl Fn(usize) -> I) -> bool {
    let mut seen = vec![false; count];
    seen[from] = true;
    let mut todo = vec![from];
    while let Some(at) = todo.pop() {
        for t in next(at) {
            if t == to {
                return true;
            }
            if !std::mem::replace(&mut seen[t], true) {
                todo.push(t);
            }
        }
    }
    false
}

/// The step that would read `from` before it has a value, if any: the rule `check_graph` and `compile` both ask of a
/// ref's source, as (that step, the node it reads). A value node source always has one (it is worked out when read). A
/// step at `at` reads it as it starts, so `from` must run before it. A value node has no place of its own: it is worked
/// out where each step that reads it runs, following value readers through to the steps behind them, so `from` must
/// run before every one of those. A value node no step reads is never worked out, so there is nothing to refuse
/// ("nothing reads" is its warning).
pub fn ref_read_too_early<I, R>(from: usize, at: usize, count: usize, is_value: impl Fn(usize) -> bool, next: impl Fn(usize) -> I + Copy, readers: impl Fn(usize) -> R) -> Option<(usize, usize)>
where
    I: IntoIterator<Item = usize>,
    R: IntoIterator<Item = usize>,
{
    if is_value(from) {
        return None;
    }
    if !is_value(at) {
        return (!runs_before(from, at, count, next)).then_some((at, at));
    }
    let mut seen = vec![false; count];
    seen[at] = true;
    let mut todo = vec![at];
    while let Some(v) = todo.pop() {
        for r in readers(v) {
            if std::mem::replace(&mut seen[r], true) {
                continue;
            }
            if is_value(r) {
                todo.push(r);
            } else if !runs_before(from, r, count, next) {
                return Some((r, v));
            }
        }
    }
    None
}

/// What a graph knows about a ref's source: `check_graph` and `compile` each answer from their own model.
pub struct RefSources<W, F, B> {
    /// A data wire from `from`.`port` ends at the ref input `to`: (to, from, port).
    pub wired: W,
    pub field: F,
    /// None: no node with that id; else the step that reads it before it runs and the node that step reads, by id
    /// (`ref_read_too_early`).
    pub before: B,
}

/// Each way a node's ref inputs are wrong, (port, message), with the words `check_graph` and `compile` both use.
pub fn ref_problems<W, F, B>(id: &str, node: &Value, src: RefSources<W, F, B>) -> Vec<(String, String)>
where
    W: Fn(&str, &str, &str) -> bool,
    F: Fn(&str) -> bool,
    B: Fn(&str) -> Option<Option<(String, String)>>,
{
    let mut out = Vec::new();
    for r in node.get("refInputs").and_then(Value::as_array).into_iter().flatten() {
        let name = r.get("name").and_then(Value::as_str).unwrap_or("");
        let Some(re) = parse_ref(name) else {
            out.push((name.to_string(), format!("{id}: ref input {} must be node.port", to_json(name))));
            continue;
        };
        let at = format!("{id}: {{{{ {name} }}}}");
        let state = re.node == STATE_NODE;
        let before = if state { None } else { (src.before)(re.node) };
        if state && !(src.field)(re.port) {
            out.push((name.to_string(), format!("{at} reads state field {}, which isn't in the graph", re.port)));
            continue;
        }
        if !state && before.is_none() {
            out.push((name.to_string(), format!("{at} reads {}, which isn't in the graph", re.node)));
            continue;
        }
        if !(src.wired)(name, re.node, re.port) {
            out.push((name.to_string(), format!("{at} needs a wire from {name}")));
        }
        if let Some(Some((step, via))) = &before {
            let reads = if step == id { String::new() } else if via == id { format!(", which reads {id}") } else { format!(", which reads {id} through {via}") };
            out.push((name.to_string(), format!("{at} reads {}, which doesn't run before {step}{reads}", re.node)));
        }
    }
    out
}
