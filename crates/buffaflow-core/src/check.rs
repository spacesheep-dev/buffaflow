//! Every problem a graph has, not only the first: what an editor shows while you draw. The errors are `compile`'s
//! rules (plan.rs), one for one and with the same words, but for four: two declared types that don't fit
//! (is_type_mismatch), and a typed value a "choice" port doesn't list (is_not_a_choice), refuse a save while compile
//! lets them run, so a run already going, or a workflow saved before a host retyped a port or changed its choices,
//! isn't failed by it; a host type with an execution output other than then or failed (is_extra_exec_out); and a {{ node.port }} with no wire into it (is_unwired_ref), which always fills in empty, so a
//! save and a start by hand refuse it while a run that is triggered goes on as before. The warnings are what `compile` lets through but a person should see.
//! A port of packages/core/src/check.ts. Pure, like `compile`.
use crate::contract::{GraphProblem, NodeKind, NodeTypeInfo, PortChoiceFor, PortSpec};
use crate::plan::{flow_type, place, valid_id, Flow, NodeTypes, DEFAULT_TIMEOUT, MAX_ITEMS, STATE_NODE};
use crate::refs::{ref_input, ref_problems, ref_read_too_early, refs_in, RefSources};
use crate::util::{js_string, parse_duration, to_json};
use crate::json::Value;
use std::collections::{HashMap, HashSet};

/// Each port: "!" for an execution port, then its name, ":type" for a data port's type, and "=" what it is.
const FLOW_PORTS: [(&str, &str, &str); 6] = [
    ("flow.router", "!run=Starts it; value=The value its routes test", "!else=Runs when no route matches; value=The value it tested, passed on; route:string=The port of the route it took"),
    ("flow.parallel", "!run=Starts every wire leaving it, at the same time", ""),
    (
        "flow.for_each",
        "!run=Starts the loop; items:list=The list to go through, at most 10,000 items",
        "!each=Runs once for each item; !done=Runs after the last item; item=The item this turn is for; index:number=The item's place in the list, from 0; count:number=The number of items",
    ),
    ("flow.collect", "!run=Runs in each turn of the For each; value=The value this turn adds to the list", "!then=Runs once, after the For each; list:list=The values the turns added, in list order; count:number=The number of values collected"),
    ("flow.join", "", "!then=Runs once the paths into it have arrived; arrived:list=The inputs that arrived, in order"),
    (
        "flow.wait",
        "!run=Starts the wait; duration:string=The time to wait, as 10m or 2h; until:number=The time to go on at, in ms or as RFC 3339 text; event:string=The name of the event to wait for; where:object=The keys and values the event's payload must hold; timeout:string=The longest to wait for the event",
        "!then=Runs when the time comes or the event arrives; !timeout=Runs when the event doesn't come in time; payload=The event's payload; signal:object=The event as it was sent",
    ),
];

/// Each flow type's title and one line on what it does, for the add-node list (flow.ts's FLOW_SAID).
const FLOW_SAID: [(&str, &str, &str); 6] = [
    ("flow.router", "Route by value", "Takes the first route whose test the value passes, else its else path"),
    ("flow.parallel", "Run in parallel", "Starts every path leaving it at the same time"),
    ("flow.for_each", "For each", "Runs its body once for each item in a list, then goes on at done"),
    ("flow.collect", "Collect", "Gathers a value from each turn of a For each into one list"),
    ("flow.join", "Join", "Goes on once the paths into it have arrived: all of them, or the first"),
    ("flow.wait", "Wait", "Pauses the run for a time, or until an event arrives"),
];

fn ports(spec: &str) -> Vec<PortSpec> {
    let port = |p: &str| {
        let (p, description) = p.split_once('=').unwrap_or((p, ""));
        let name = p.trim_start_matches('!');
        let (name, ty) = name.split_once(':').map_or((name, None), |(n, t)| (n, Some(t.to_string())));
        PortSpec { name: name.into(), execution: p.starts_with('!'), ty, description: Some(description.into()).filter(|d: &String| !d.is_empty()), ..Default::default() }
    };
    spec.split("; ").filter(|p| !p.is_empty()).map(port).collect()
}

/// The flow node types as a registry would list them, with their data ports (docs/semantics.md, 4).
pub fn flow_node_types() -> Vec<NodeTypeInfo> {
    let said = |name: &str| FLOW_SAID.iter().find(|s| s.0 == name);
    let ty = |(name, inputs, outputs): &(&str, &str, &str)| NodeTypeInfo {
        name: name.to_string(),
        kind: NodeKind::Flow,
        inputs: ports(inputs),
        outputs: ports(outputs),
        timeout: None,
        version: Some("1".into()),
        title: said(name).map(|s| s.1.into()),
        description: said(name).map(|s| s.2.into()),
        ..Default::default()
    };
    FLOW_PORTS.iter().map(ty).collect()
}

/// The only execution outputs an action or a trigger may have: it goes on, or it failed. A host type that lists
/// another (an approval's yes and no, a lookup's missing) is refused at save, and the editor draws only these two.
/// Compile still takes such a wire, so a run already going isn't failed by it. TS's EXEC_OUTS.
pub const EXEC_OUTS: [&str; 2] = ["then", "failed"];

/// An error of check_graph's that compile doesn't make: a host type lists an execution output that isn't then or failed.
pub fn is_extra_exec_out(p: &GraphProblem) -> bool {
    p.severity == "error" && p.message.ends_with(", but an action or trigger goes on only at then or failed")
}

/// A router's route ports, as far as its `values.routes` can be read.
fn route_ports(node: &Value) -> Vec<&str> {
    let routes = node.get("values").and_then(|v| v.get("routes")).and_then(Value::as_array);
    routes.into_iter().flatten().filter_map(|r| r.as_object()?.get("port")?.as_str()).collect()
}

/// An error of check_graph's that compile doesn't make: two declared types that don't fit. A save refuses it; a run
/// doesn't. TS's typeMismatch: / gives .+, but .+ (takes|is) /.
pub fn is_type_mismatch(p: &GraphProblem) -> bool {
    let after = |text: &str, word: &str| text.char_indices().skip(1).find(|(i, _)| text[*i..].starts_with(word)).map(|(i, _)| i + word.len());
    let m = &p.message;
    let Some(a) = m.find(" gives ") else { return false };
    let rest = &m[a + " gives ".len()..];
    let fits = |rest: &str| after(rest, ", but ").is_some_and(|b| after(&rest[b..], " takes ").is_some() || after(&rest[b..], " is ").is_some());
    p.severity == "error" && fits(rest)
}

/// An error of check_graph's that compile doesn't make: a "choice" port holds a typed value that isn't one of its
/// choices. TS's notAChoice.
pub fn is_not_a_choice(p: &GraphProblem) -> bool {
    p.severity == "error" && p.message.contains(" takes one of its choices, not ")
}

/// An error of check_graph's that compile doesn't make: a {{ node.port }} in a text value with no wire into it, so it
/// fills in empty. TS's unwiredRef.
pub fn is_unwired_ref(p: &GraphProblem) -> bool {
    p.severity == "error" && p.message.ends_with(" }} has no wire, so it fills in empty")
}

/// The port type whose `choices` are all it takes: a typed value must be one of them. A wire into it carries a string.
pub const CHOICE: &str = "choice";

/// Two data types fit when they are the same, or either side doesn't say (unset, "any", "json"), or one says only
/// the outer type of the other ("list" and "list<number>"). A "choice" is a string to a wire, a proto's numbers
/// ("int64", "double") are a "number" and its "bool" a "boolean".
pub fn types_fit(from: Option<&str>, to: Option<&str>) -> bool {
    let open = |t: Option<&str>| matches!(t, None | Some("" | "any" | "json"));
    fn base(t: &str) -> &str {
        match t {
            CHOICE => "string",
            "bool" => "boolean",
            "double" | "float" | "int32" | "int64" | "uint32" | "uint64" | "sint32" | "sint64" | "fixed32" | "fixed64" | "sfixed32" | "sfixed64" => "number",
            t => t,
        }
    }
    let (from, to) = (from.map(base), to.map(base));
    let outer = |t: &str| t.split('<').next().unwrap_or("").to_string();
    match (from, to) {
        (Some(f), Some(t)) if !open(from) && !open(to) && f != t => (f == outer(f) || t == outer(t)) && outer(f) == outer(t),
        _ => true,
    }
}

struct N<'a> {
    id: &'a str,
    node: &'a Value,
    ty: NodeTypeInfo,
    known: bool,
    flow: Option<Flow>,
    chain: Vec<String>,
    reachable: bool,
    exec: Vec<(String, Vec<usize>)>,
    all_exec: Vec<usize>,
    /// Data wires in, by port: the source node (None: state) and its port.
    data_in: Vec<(String, Vec<(Option<usize>, String)>)>,
    read: bool,
    state_sets: Vec<String>,
}
impl N<'_> {
    /// `compile`'s rule: the port is an execution output of the node's type (an unknown type is taken as an action).
    fn is_exec_out(&self, port: &str) -> bool {
        let outputs = |ty: &NodeTypeInfo| ty.outputs.iter().any(|o| o.execution && o.name == port);
        match self.flow {
            _ if self.ty.kind == NodeKind::Value => false,
            _ if port == "failed" => true,
            None => port == "then" || (self.known && outputs(&self.ty)),
            Some(Flow::Parallel) => true,
            Some(Flow::Router) => port == "else" || route_ports(self.node).contains(&port),
            _ => outputs(&self.ty),
        }
    }
    fn data_out(&self, port: &str) -> Option<&PortSpec> {
        self.ty.outputs.iter().find(|o| !o.execution && o.name == port)
    }
}
fn is_prefix(a: &[String], b: &[String]) -> bool {
    a.len() <= b.len() && a.iter().zip(b).all(|(x, y)| x == y)
}
fn declares(ports: &[PortSpec], execution: bool) -> bool {
    ports.iter().any(|p| p.execution == execution)
}

#[derive(Default)]
struct Problems {
    list: Vec<GraphProblem>,
    seen: HashSet<String>,
}
impl Problems {
    fn add(&mut self, severity: &str, message: String, node: Option<&str>, port: Option<&str>, wire: Option<&str>) {
        let p = GraphProblem { node: node.map(String::from), port: port.map(String::from), wire: wire.map(String::from), message, severity: severity.into() };
        if self.seen.insert(to_json(&p)) {
            self.list.push(p);
        }
    }
    fn err(&mut self, message: String, node: Option<&str>, port: Option<&str>, wire: Option<&str>) {
        self.add("error", message, node, port, wire)
    }
    fn warn(&mut self, message: String, node: Option<&str>, port: Option<&str>, wire: Option<&str>) {
        self.add("warning", message, node, port, wire)
    }
}

pub fn check_graph(graph: &Value, node_type: NodeTypes) -> Vec<GraphProblem> {
    let mut out = Problems::default();
    let (Some(graph_nodes), Some(wires)) = (graph.get("nodes").and_then(Value::as_array), graph.get("wires").and_then(Value::as_array)) else {
        out.err("graph needs nodes and wires".into(), None, None, None);
        return out.list;
    };
    if let Some(i) = graph_nodes.iter().chain(wires).position(|x| !x.is_object()) {
        let at = if i < graph_nodes.len() { format!("graph.nodes[{i}]") } else { format!("graph.wires[{}]", i - graph_nodes.len()) };
        out.err(format!("{at}: must be an object"), None, None, None);
        return out.list;
    }
    let mut fields: HashMap<&str, Option<&str>> = HashMap::new();
    for f in graph.get("state").and_then(Value::as_array).into_iter().flatten() {
        fields.insert(f.get("name").and_then(Value::as_str).unwrap_or(""), f.get("type").and_then(Value::as_str));
    }

    // ---- nodes ----
    let mut nodes: Vec<N> = Vec::new();
    let mut by_id: HashMap<&str, usize> = HashMap::new();
    for node in graph_nodes {
        let Some(id) = node.get("id").and_then(Value::as_str).filter(|id| valid_id(id)) else {
            out.err(format!("bad node id: {}", js_string(node.get("id"))), node.get("id").and_then(Value::as_str), None, None);
            continue;
        };
        let at = Some(id);
        if id == STATE_NODE {
            out.err(format!("node id \"{STATE_NODE}\" is reserved for state fields"), at, None, None);
            continue;
        }
        if by_id.contains_key(id) {
            out.err(format!("two nodes are called {id}"), at, None, None);
            continue;
        }
        let type_name = js_string(node.get("type"));
        let flow = flow_type(&type_name).map(|f| f.0);
        let found = match flow {
            Some(_) => flow_node_types().into_iter().find(|t| t.name == type_name),
            None => Some(&type_name).filter(|t| !t.starts_with("flow.")).and_then(|t| node_type(t)).filter(|t| t.kind != NodeKind::Flow),
        };
        let known = found.is_some();
        if !known {
            out.err(format!("unknown node type: {type_name}"), at, None, None);
        }
        let ty = found.unwrap_or(NodeTypeInfo { name: type_name, kind: NodeKind::Action, inputs: vec![], outputs: vec![], ..Default::default() });
        let timeout = node.get("timeout").filter(|t| !t.is_null()).cloned().or(ty.timeout.clone().map(Value::String)).unwrap_or(DEFAULT_TIMEOUT.into());
        if parse_duration(Some(&timeout)).is_none() {
            out.err(format!("{id}: bad timeout {}", to_json(&timeout)), at, None, None);
        }
        if let Some(r) = node.get("retry").filter(|r| r.get("maxAttempts").and_then(Value::as_f64).is_some_and(|m| m > 1.0)) {
            if ["initialInterval", "maxInterval"].iter().any(|k| r.get(k).is_some_and(|v| parse_duration(Some(v)).is_none())) {
                out.err(format!("{id}: bad retry interval"), at, None, None);
            }
        }
        if flow.is_none() && known && matches!(ty.kind, NodeKind::Action | NodeKind::Event) {
            for o in ty.outputs.iter().filter(|o| o.execution && !EXEC_OUTS.contains(&o.name.as_str())) {
                out.err(format!("{id}: {} has an execution output {}, but an action or trigger goes on only at then or failed", ty.name, o.name), at, Some(&o.name), None);
            }
        }
        let value = |key: &str| node.get("values").and_then(|v| v.get(key));
        match flow {
            Some(Flow::Router) => match value("routes").filter(|r| !r.is_null()).map(Value::as_array) {
                Some(None) => out.err(format!("{id}: routes must be a list"), at, None, None),
                routes => {
                    for r in routes.flatten().into_iter().flatten() {
                        match r.as_object().and_then(|r| r.get("port")).and_then(Value::as_str) {
                            None => out.err(format!("{id}: each route needs a port"), at, None, None),
                            Some(port) if r.get("when").is_some_and(|w| !w.is_object()) => out.err(format!("{id}: a route's when must be an object"), at, Some(port), None),
                            _ => {}
                        }
                    }
                }
            },
            Some(Flow::Join) => {
                if value("mode").is_some_and(|m| !matches!(m.as_str(), Some("all" | "any"))) {
                    out.err(format!("{id}: mode must be all or any"), at, None, None);
                }
            }
            Some(Flow::ForEach) => {
                if value("concurrency").is_some_and(|c| c.as_f64().is_none_or(|c| c.fract() != 0.0 || c < 1.0)) {
                    out.err(format!("{id}: concurrency must be a whole number from 1"), at, None, None);
                }
                if let Some(n) = value("items").and_then(Value::as_array).map(Vec::len).filter(|n| *n > MAX_ITEMS) {
                    out.warn(format!("{id}: items has {n}, and a For each takes at most {MAX_ITEMS}"), at, Some("items"), None);
                }
            }
            _ => {}
        }
        by_id.insert(id, nodes.len());
        nodes.push(N { id, node, ty, known, flow, chain: vec![], reachable: false, exec: vec![], all_exec: vec![], data_in: vec![], read: false, state_sets: vec![] });
    }
    let events: Vec<usize> = (0..nodes.len()).filter(|i| nodes[*i].ty.kind == NodeKind::Event).collect();
    if events.len() != 1 {
        out.err(format!("graph needs exactly one event node, found {}", events.len()), None, None, None);
    }

    // ---- wires ----
    for w in wires {
        let end = |a: &str, b: &str| w.get(a).and_then(|e| e.get(b)).and_then(Value::as_str);
        let (Some(from_node), Some(from_port), Some(to_node), Some(to_port)) = (end("from", "node"), end("from", "port"), end("to", "node"), end("to", "port")) else {
            out.err("a wire needs from and to".into(), None, None, None);
            continue;
        };
        let wire = format!("{from_node}.{from_port}->{to_node}.{to_port}");
        let wire = Some(wire.as_str());
        let to = by_id.get(to_node).copied().filter(|_| to_node != STATE_NODE);
        let to_missing = to_node != STATE_NODE && to.is_none();
        if to_missing {
            out.err(format!("a wire ends at {to_node}, which isn't in the graph"), None, None, wire);
        }
        // A data wire's end at a node: does the type have that input, and does the value fit it?
        let data_end = |out: &mut Problems, nodes: &mut Vec<N>, to: usize, from: Option<usize>, from_type: Option<&str>, said: String| {
            let n = &mut nodes[to];
            match n.data_in.iter_mut().find(|(p, _)| p == to_port) {
                Some((_, list)) => list.push((from, from_port.to_string())),
                None => n.data_in.push((to_port.to_string(), vec![(from, from_port.to_string())])),
            }
            // A ref input ({{ node.port }} in a text value) is one of the node's inputs too.
            let ref_spec = ref_input(n.node, to_port).map(|(execution, ty)| PortSpec { name: to_port.into(), execution, ty: ty.map(String::from), ..Default::default() });
            let spec = n.ty.inputs.iter().find(|i| i.name == to_port).or(ref_spec.as_ref());
            let message = match spec {
                _ if !n.known => return,
                Some(s) if s.execution => format!("{said} is a value, but {}.{to_port} starts the node: use an execution output", n.id),
                // a setting takes a typed or picked value, never a wire (a graph saved before it became one)
                Some(s) if s.setting => {
                    return out.err(format!("{}.{to_port} is a setting of the node, not a port: set its value instead of wiring {said} into it", n.id), Some(n.id), Some(to_port), wire);
                }
                None if n.flow == Some(Flow::Join) => format!("{said} is a value, and a Join takes only execution wires"),
                None if declares(&n.ty.inputs, false) => format!("{} has no input called {to_port}", n.id),
                Some(s) if !types_fit(from_type, s.ty.as_deref()) => {
                    return out.err(format!("{said} gives {}, but {}.{to_port} takes {}", from_type.unwrap_or(""), n.id, s.ty.as_deref().unwrap_or("")), Some(n.id), Some(to_port), wire);
                }
                _ => return,
            };
            out.warn(message, Some(n.id), Some(to_port), wire);
        };
        if from_node == STATE_NODE {
            match (to, fields.get(from_port)) {
                _ if to_missing => {}
                (None, _) => out.err("a wire can't go from state to state".into(), None, None, wire),
                (Some(to), None) => out.err(format!("no state field called {from_port}"), Some(nodes[to].id), Some(to_port), wire),
                (Some(to), Some(ty)) => data_end(&mut out, &mut nodes, to, None, *ty, format!("state.{from_port}")),
            }
            continue;
        }
        let Some(&from) = by_id.get(from_node) else {
            out.err(format!("a wire starts at {from_node}, which isn't in the graph"), None, None, wire);
            continue;
        };
        if to_missing {
            continue;
        }
        let exec = nodes[from].is_exec_out(from_port);
        let Some(to) = to else {
            let field = to_port.strip_prefix("set ").unwrap_or("");
            let at = (Some(nodes[from].id), Some(from_port));
            match fields.get(field) {
                None => out.err(format!("no state field to set at port {}", to_json(to_port)), at.0, at.1, wire),
                Some(_) if nodes.iter().any(|n| n.state_sets.iter().any(|f| f == field)) => out.err(format!("two wires set state field {field}"), at.0, at.1, wire),
                Some(field_type) => {
                    nodes[from].state_sets.push(field.to_string());
                    nodes[from].read = true;
                    let gives = nodes[from].data_out(from_port).and_then(|o| o.ty.as_deref());
                    if !exec && !types_fit(gives, *field_type) {
                        out.err(format!("{from_node}.{from_port} gives {}, but state field {field} is {}", gives.unwrap_or(""), field_type.unwrap_or("")), at.0, at.1, wire);
                    }
                }
            }
            continue;
        };
        if !exec {
            nodes[from].read = true;
            let spec = nodes[from].data_out(from_port).cloned();
            if nodes[from].known && spec.is_none() && declares(&nodes[from].ty.outputs, false) {
                out.warn(format!("{from_node} has no output called {from_port}"), Some(nodes[from].id), Some(from_port), wire);
            }
            data_end(&mut out, &mut nodes, to, Some(from), spec.as_ref().and_then(|s| s.ty.as_deref()), format!("{from_node}.{from_port}"));
            continue;
        }
        let t = &nodes[to];
        let side = w.get("side") == Some(&Value::Bool(true));
        if matches!(t.ty.kind, NodeKind::Value | NodeKind::Event) {
            out.err(format!("{to_node} can't be started by an execution wire"), Some(t.id), Some(to_port), wire);
            continue;
        }
        if side && t.flow == Some(Flow::Join) {
            out.err(format!("a side wire can't go into Join {to_node}"), Some(t.id), Some(to_port), wire);
            continue;
        }
        if t.known && t.flow != Some(Flow::Join) {
            match t.ty.inputs.iter().find(|i| i.name == to_port) {
                Some(spec) if !spec.execution => out.warn(format!("{from_node}.{from_port} starts a node, but {to_node}.{to_port} takes a value"), Some(t.id), Some(to_port), wire),
                None if declares(&t.ty.inputs, true) => out.warn(format!("{to_node} has no input called {to_port}"), Some(t.id), Some(to_port), wire),
                _ => {}
            }
        }
        let f = &mut nodes[from];
        match f.exec.iter_mut().find(|(p, _)| p == from_port) {
            Some((_, list)) => list.push(to),
            None => f.exec.push((from_port.to_string(), vec![to])),
        }
        f.all_exec.push(to);
    }

    // ---- no execution cycles ----
    let mut colour = vec![0u8; nodes.len()];
    for root in 0..nodes.len() {
        if colour[root] != 0 {
            continue;
        }
        let mut stack = vec![(root, 0usize)];
        colour[root] = 1;
        while let Some(top) = stack.last_mut() {
            let t = nodes[top.0].all_exec.get(top.1).copied();
            top.1 += 1;
            match t {
                None => {
                    colour[top.0] = 2;
                    stack.pop();
                }
                Some(t) if colour[t] == 1 => out.err(format!("execution wires loop through {}", nodes[t].id), Some(nodes[t].id), None, None),
                Some(t) if colour[t] == 0 => {
                    colour[t] = 1;
                    stack.push((t, 0));
                }
                _ => {}
            }
        }
    }

    // ---- For each bodies: every node's chain ----
    let mut queue = events.clone();
    events.iter().for_each(|e| nodes[*e].reachable = true);
    let mut qi = 0;
    while qi < queue.len() {
        let p = queue[qi];
        qi += 1;
        let (flow, chain, id) = (nodes[p].flow, nodes[p].chain.clone(), nodes[p].id);
        if flow == Some(Flow::Collect) && chain.is_empty() {
            out.err(format!("Collect {id} must be inside a For each"), Some(id), None, None);
        }
        for (port, list) in nodes[p].exec.clone() {
            let mut chain = chain.clone();
            if flow == Some(Flow::ForEach) && port == "each" {
                chain.push(id.to_string());
            } else if flow == Some(Flow::Collect) && port == "then" {
                chain.pop();
            }
            for t in list {
                let n = &mut nodes[t];
                if !n.reachable {
                    n.reachable = true;
                    n.chain = chain.clone();
                    queue.push(t);
                } else if n.chain != chain {
                    out.err(format!("{} is both inside and outside a For each body ({} and {})", n.id, place(&n.chain), place(&chain)), Some(n.id), None, None);
                }
            }
        }
    }

    // ---- value nodes live in the deepest body they read from ----
    fn value_chain(nodes: &mut [N], seen: &mut [u8], out: &mut Problems, v: usize) -> Vec<String> {
        if seen[v] != 0 {
            if seen[v] == 1 {
                out.err(format!("value nodes read each other in a loop through {}", nodes[v].id), Some(nodes[v].id), None, None);
            }
            return nodes[v].chain.clone();
        }
        seen[v] = 1;
        let mut chain: Vec<String> = vec![];
        for (src, port) in nodes[v].data_in.iter().flat_map(|(_, list)| list.clone()).collect::<Vec<_>>() {
            let c = match src {
                None => vec![],
                Some(s) if nodes[s].ty.kind == NodeKind::Value => value_chain(nodes, seen, out, s),
                Some(s) if !nodes[s].reachable => continue,
                Some(s) => {
                    let mut c = nodes[s].chain.clone();
                    if nodes[s].flow == Some(Flow::ForEach) && (port == "item" || port == "index") {
                        c.push(nodes[s].id.to_string());
                    } else if nodes[s].flow == Some(Flow::Collect) {
                        c.pop();
                    }
                    c
                }
            };
            if is_prefix(&chain, &c) {
                chain = c;
            } else if !is_prefix(&c, &chain) {
                out.err(format!("{} reads from two different For each bodies", nodes[v].id), Some(nodes[v].id), None, None);
            }
        }
        nodes[v].chain = chain.clone();
        seen[v] = 2;
        chain
    }
    let mut seen = vec![0u8; nodes.len()];
    for v in 0..nodes.len() {
        if nodes[v].ty.kind == NodeKind::Value {
            value_chain(&mut nodes, &mut seen, &mut out, v);
        }
    }

    for p in &nodes {
        // ---- state sets only from outside every For each ----
        if !p.state_sets.is_empty() && p.chain.len() as i32 - (p.flow == Some(Flow::Collect)) as i32 > 0 {
            out.err(format!("state field {} is set inside a For each ({}): set it from a Collect", p.state_sets[0], p.id), Some(p.id), None, None);
        }
    }
    // ---- refs: each ref input reads node.port through its own wire, from a node that has run by then ----
    let mut readers: Vec<Vec<usize>> = nodes.iter().map(|_| vec![]).collect();
    for (to, p) in nodes.iter().enumerate() {
        for from in p.data_in.iter().flat_map(|d| d.1.iter()).filter_map(|w| w.0) {
            readers[from].push(to);
        }
    }
    for (i, p) in nodes.iter().enumerate() {
        let sources = RefSources {
            wired: |to: &str, from: &str, port: &str| {
                let from = if from == STATE_NODE { None } else { by_id.get(from).copied() };
                p.data_in.iter().any(|(name, list)| name == to && list.iter().any(|w| w.0 == from && w.1 == port))
            },
            field: |name: &str| fields.contains_key(name),
            before: |id: &str| {
                let value = |n: usize| nodes[n].ty.kind == NodeKind::Value;
                by_id.get(id).map(|&s| ref_read_too_early(s, i, nodes.len(), value, |n| nodes[n].all_exec.iter().copied(), |n| readers[n].iter().copied()).map(|(r, v)| (nodes[r].id.to_string(), nodes[v].id.to_string())))
            },
        };
        for (port, message) in ref_problems(p.id, p.node, sources) {
            out.err(message, Some(p.id), Some(&port), None);
        }
        // A ref with no wire into it is never filled in: the engine gives it nothing. Nobody means that, so it is an
        // error here (compile lets it run: is_unwired_ref). A ref input the node lists has its own words just above (it
        // needs a wire, or reads what isn't there), so this is said only where there is no ref input at all.
        let listed = |name: &str| p.node.get("refInputs").and_then(Value::as_array).into_iter().flatten().any(|r| r.get("name").and_then(Value::as_str) == Some(name));
        for r in refs_in(p.node).iter().filter(|r| !p.data_in.iter().any(|d| d.0 == r.name) && !listed(r.name)) {
            out.err(format!("{}: {{{{ {} }}}} has no wire, so it fills in empty", p.id, r.name), Some(p.id), Some(r.name), None);
        }
    }
    // ---- what compile lets through ----
    for p in &nodes {
        if p.ty.kind == NodeKind::Value {
            if !p.read {
                out.warn(format!("nothing reads {}", p.id), Some(p.id), None, None);
            }
        } else if !p.reachable && p.ty.kind != NodeKind::Event && !events.is_empty() {
            out.warn(format!("{} is never reached: no execution wire leads to it", p.id), Some(p.id), None, None);
        }
        for i in p.ty.inputs.iter().filter(|i| p.known && i.required && !i.execution && !p.data_in.iter().any(|d| d.0 == i.name)) {
            if p.node.get("values").and_then(|v| v.get(&i.name)).is_none_or(Value::is_null) {
                out.warn(format!("{} needs a value or a wire for {}", p.id, i.name), Some(p.id), Some(&i.name), None);
            }
        }
        // A "choice" port takes only what it lists. A wire or a {{ ref }} is filled in by the run, so only a typed
        // value is checked; a type listed with no choices (none to offer yet) takes anything.
        let wired = |name: &str| p.data_in.iter().any(|d| d.0 == name);
        let typed = |name: &str| p.node.get("values").and_then(|v| v.get(name));
        let filled = |v: Option<&Value>| matches!(v, Some(Value::String(s)) if s.contains("{{"));
        for i in p.ty.inputs.iter().filter(|i| p.known && i.ty.as_deref() == Some(CHOICE) && !i.execution && !wired(&i.name)) {
            let Some(choices) = i.choices.as_deref().filter(|c| !c.is_empty()) else { continue };
            let Some(v) = typed(&i.name).filter(|v| !v.is_null() && v.as_str() != Some("") && !filled(Some(v))) else { continue };
            // a choice offered under another input's value counts when that input holds it, or is filled in by the run
            let offered = |f: &PortChoiceFor| typed(&f.port).and_then(Value::as_str) == Some(f.value.as_str()) || wired(&f.port) || filled(typed(&f.port));
            if !choices.iter().any(|c| v.as_str() == Some(c.value.as_str()) && c.for_.as_ref().is_none_or(offered)) {
                out.err(format!("{}.{} takes one of its choices, not {}", p.id, i.name, crate::json::to_string(v)), Some(p.id), Some(&i.name), None);
            }
        }
    }
    out.list
}
