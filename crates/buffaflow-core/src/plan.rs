//! A graph, compiled once per run into what the walker needs: each node's wires by port, the For each bodies,
//! what is upstream of each Join. Pure: the same graph and node types give the same plan (docs/semantics.md, 1-4).
use crate::contract::{NodeKind, NodeTypeInfo, PortSpec, Resource};
use crate::refs::{ref_problems, ref_read_too_early, RefSources};
use crate::util::{field, js_string, parse_duration, to_json, FastMap, Obj};
use crate::json::Value;
use std::cell::OnceCell;
use std::collections::HashSet;
use std::rc::Rc;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Flow {
    Router,
    Parallel,
    ForEach,
    Collect,
    Join,
    Wait,
}

/// A flow type's kind and its execution outputs (a Router's are its routes, a Parallel's every wire).
pub fn flow_type(name: &str) -> Option<(Flow, &'static [&'static str])> {
    Some(match name {
        "flow.router" => (Flow::Router, &[]),
        "flow.parallel" => (Flow::Parallel, &[]),
        "flow.for_each" => (Flow::ForEach, &["each", "done"]),
        "flow.collect" => (Flow::Collect, &["then"]),
        "flow.join" => (Flow::Join, &["then"]),
        "flow.wait" => (Flow::Wait, &["then", "timeout"]),
        _ => return None,
    })
}

pub const STATE_NODE: &str = "state";
pub const DEFAULT_TIMEOUT: &str = "60s";
pub const MAX_ITEMS: usize = 10_000;
/// The most a For each's items may take as JSON: the list is held whole while it runs.
pub const MAX_ITEMS_BYTES: usize = 8 * 1024 * 1024;

pub type NodeTypes<'a> = &'a dyn Fn(&str) -> Option<NodeTypeInfo>;

#[derive(Clone, Debug)]
pub struct ExecTarget {
    pub node: usize,
    pub port: String,
    pub side: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WireKind {
    State,
    Iter,
    Step,
}

#[derive(Clone, Debug)]
pub struct DataWire {
    pub kind: WireKind,
    pub src: Option<usize>,
    pub port: String,
    pub default: Option<Value>,
    /// How many levels of the reader's place the source's step id shares; -1 when it can never have a value there.
    pub depth: i32,
}

#[derive(Clone, Debug)]
pub struct Retry {
    pub max: f64,
    pub initial: f64,
    pub backoff: f64,
    pub max_interval: f64,
}

#[derive(Clone, Debug)]
pub struct StateSet {
    pub port: String,
    pub field: String,
    pub shared: bool,
}

#[derive(Clone, Debug)]
pub struct NodePlan {
    pub id: String,
    /// The graph's node, for the host: copied out of the graph when first asked for (`Plan::node_value`).
    node: OnceCell<Rc<Value>>,
    pub type_name: String,
    pub kind: NodeKind,
    pub flow: Option<Flow>,
    /// The For each nodes around it, outermost first.
    pub chain: Vec<String>,
    pub reachable: bool,
    pub exec: Vec<(String, Vec<ExecTarget>)>,
    pub all_exec: Vec<ExecTarget>,
    pub data_in: Vec<(String, Vec<DataWire>)>,
    pub state_sets: Vec<StateSet>,
    pub required: Rc<Vec<String>>,
    pub timeout_ms: f64,
    pub timeout_text: String,
    pub retry: Option<Retry>,
    /// Join: every node that can reach it over non-side execution wires.
    pub upstream: HashSet<usize>,
    pub join_any: bool,
    /// For each: the Collects directly in its body, in graph order.
    pub collects: Vec<usize>,
    pub concurrency: usize,
    pub routes: Vec<(String, Option<Obj>)>,
    pub exec_out: Rc<HashSet<String>>,
    /// A resource's value node: the engine makes its full name, and no host is asked.
    pub resource: Option<Rc<Resource>>,
}

impl NodePlan {
    pub fn targets(&self, port: &str) -> &[ExecTarget] {
        if port == "*" {
            return &self.all_exec;
        }
        self.exec.iter().find(|(p, _)| p == port).map_or(&[], |(_, l)| l)
    }
    fn is_exec_out(&self, port: &str) -> bool {
        if self.kind == NodeKind::Value {
            return false;
        }
        match self.flow {
            _ if port == "failed" => true,
            Some(Flow::Parallel) => true,
            Some(Flow::Router) => port == "else" || self.routes.iter().any(|r| r.0 == port),
            None => port == "then" || self.exec_out.contains(port),
            _ => self.exec_out.contains(port),
        }
    }
}

/// A wire as the graph has it, whatever its kind: replay uses only these (no node type needed).
#[derive(Clone, Debug)]
pub struct RawWire {
    pub port: String,
    pub to: String,
    /// The node it goes to, when the graph has it.
    pub to_node: Option<usize>,
    pub to_port: String,
    pub side: bool,
}

#[derive(Clone, Debug, Default)]
pub struct Plan {
    pub nodes: Vec<NodePlan>,
    pub by_id: FastMap<String, usize>,
    /// Every wire leaving a node, in graph order.
    pub raw: FastMap<String, Vec<RawWire>>,
    pub event: Option<usize>,
    /// State fields: name, default, kept across runs.
    pub fields: Vec<(String, Value, bool)>,
    pub node_types: Obj,
    pub error: Option<String>,
}

impl Plan {
    pub fn node(&self, id: &str) -> Option<&NodePlan> {
        self.by_id.get(id).map(|i| &self.nodes[*i])
    }
    /// Node `i` as `graph` has it (the graph this plan was compiled from: its nodes are the plan's, in order).
    pub fn node_value(&self, i: usize, graph: &Value) -> Rc<Value> {
        self.nodes[i].node.get_or_init(|| Rc::new(graph["nodes"][i].clone())).clone()
    }
    pub fn field(&self, name: &str) -> Option<&(String, Value, bool)> {
        self.fields.iter().find(|f| f.0 == name)
    }
}

pub fn valid_id(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty() && b.len() <= 32 && b[0].is_ascii_lowercase() && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

fn is_prefix(a: &[String], b: &[String]) -> bool {
    a.len() <= b.len() && a.iter().zip(b).all(|(x, y)| x == y)
}
pub(crate) fn place(chain: &[String]) -> String {
    if chain.is_empty() {
        "outside".into()
    } else {
        format!("in {}", chain.join(" > "))
    }
}

struct In {
    from: Option<usize>,
    port: String,
    default: Option<Value>,
}

pub fn compile(graph: &Value, node_type: NodeTypes) -> Plan {
    let mut plan = Plan::default();
    macro_rules! fail {
        ($($m:tt)*) => {{
            plan.error.get_or_insert(format!($($m)*));
            return plan;
        }};
    }
    for f in graph.get("state").and_then(Value::as_array).into_iter().flatten() {
        let name = f.get("name").and_then(Value::as_str).unwrap_or("");
        let field = (name.to_string(), f.get("default").cloned().unwrap_or(Value::Null), f.get("scope").and_then(Value::as_str) == Some("GRAPH_STATE_SCOPE_EVERY_RUN"));
        match plan.fields.iter_mut().find(|x| x.0 == name) {
            Some(had) => *had = field,
            None => plan.fields.push(field),
        }
    }

    // ---- nodes ----
    let (Some(nodes), Some(wires)) = (graph.get("nodes").and_then(Value::as_array), graph.get("wires").and_then(Value::as_array)) else { fail!("graph needs nodes and wires") };
    let mut events = Vec::new();
    // What a node takes from its type, worked out once per type: a graph has many nodes of few types.
    struct Ty {
        kind: NodeKind,
        required: Rc<Vec<String>>,
        exec_out: Rc<HashSet<String>>,
        timeout: Value,
        timeout_ms: Option<f64>,
        resource: Option<Rc<Resource>>,
    }
    let mut types: FastMap<String, Rc<Ty>> = FastMap::default();
    for node in nodes {
        let Some(id) = field(node, "id").and_then(Value::as_str).filter(|id| valid_id(id)) else { fail!("bad node id: {}", js_string(node.get("id"))) };
        if id == STATE_NODE {
            fail!("node id \"{STATE_NODE}\" is reserved for state fields");
        }
        if plan.by_id.contains_key(id) {
            fail!("two nodes are called {id}");
        }
        let type_name = js_string(field(node, "type"));
        let flow = flow_type(&type_name);
        let ty = match types.get(&type_name) {
            Some(ty) => ty.clone(),
            None => {
                let info = match flow {
                    Some((_, outs)) => NodeTypeInfo {
                        name: type_name.clone(),
                        kind: NodeKind::Flow,
                        inputs: vec![],
                        outputs: outs.iter().map(|n| PortSpec { name: n.to_string(), execution: true, ..Default::default() }).collect(),
                        timeout: None,
                        version: Some("1".into()),
                        ..Default::default()
                    },
                    None if type_name.starts_with("flow.") => fail!("unknown node type: {type_name}"),
                    None => match node_type(&type_name).filter(|t| t.kind != NodeKind::Flow) {
                        Some(t) => {
                            plan.node_types.insert(type_name.clone(), t.version.clone().unwrap_or_default().into());
                            t
                        }
                        None => {
                            // Keep going with a stand-in, so a journal whose type has since gone can still be replayed.
                            plan.error.get_or_insert(format!("unknown node type: {type_name}"));
                            NodeTypeInfo { name: type_name.clone(), kind: NodeKind::Action, inputs: vec![], outputs: vec![], ..Default::default() }
                        }
                    },
                };
                let timeout = info.timeout.map_or(DEFAULT_TIMEOUT.into(), Value::String);
                let ty = Rc::new(Ty {
                    kind: info.kind,
                    required: Rc::new(info.inputs.iter().filter(|i| i.required && !i.execution).map(|i| i.name.clone()).collect()),
                    exec_out: Rc::new(info.outputs.iter().filter(|o| o.execution).map(|o| o.name.clone()).collect()),
                    timeout_ms: parse_duration(Some(&timeout)),
                    timeout,
                    resource: info.resource.map(Rc::new),
                });
                types.insert(type_name.clone(), ty.clone());
                ty
            }
        };
        let own_timeout = field(node, "timeout").filter(|t| !t.is_null());
        let timeout = own_timeout.unwrap_or(&ty.timeout);
        let Some(timeout_ms) = own_timeout.map_or(ty.timeout_ms, |t| parse_duration(Some(t))) else { fail!("{id}: bad timeout {}", to_json(timeout)) };
        let mut retry = None;
        if let Some(r) = field(node, "retry").filter(|r| r.get("maxAttempts").and_then(Value::as_f64).is_some_and(|m| m > 1.0)) {
            let interval = |key: &str, unset: f64| match r.get(key) {
                None => Some(unset),
                some => parse_duration(some),
            };
            let (Some(initial), Some(max_interval)) = (interval("initialInterval", 1000.0), interval("maxInterval", 300_000.0)) else { fail!("{id}: bad retry interval") };
            let backoff = r.get("backoff").and_then(Value::as_f64).filter(|b| *b > 0.0).unwrap_or(2.0);
            retry = Some(Retry { max: r["maxAttempts"].as_f64().unwrap_or(1.0).floor(), initial, backoff, max_interval });
        }
        let mut p = NodePlan {
            id: id.to_string(),
            node: OnceCell::new(),
            type_name,
            kind: ty.kind,
            flow: flow.map(|f| f.0),
            chain: vec![],
            reachable: false,
            exec: vec![],
            all_exec: vec![],
            data_in: vec![],
            state_sets: vec![],
            required: ty.required.clone(),
            timeout_ms,
            timeout_text: timeout.as_str().unwrap_or("").to_string(),
            retry,
            upstream: HashSet::new(),
            join_any: false,
            collects: vec![],
            concurrency: 1,
            routes: vec![],
            exec_out: ty.exec_out.clone(),
            resource: ty.resource.clone(),
        };
        let value = |key: &str| field(node, "values").and_then(|v| v.get(key));
        match p.flow {
            Some(Flow::Router) => {
                let none = Value::Array(vec![]);
                let Some(routes) = value("routes").filter(|r| !r.is_null()).unwrap_or(&none).as_array() else { fail!("{id}: routes must be a list") };
                for r in routes {
                    let Some(port) = r.as_object().and_then(|r| r.get("port")).and_then(Value::as_str) else { fail!("{id}: each route needs a port") };
                    if r.get("when").is_some_and(|w| !w.is_object()) {
                        fail!("{id}: a route's when must be an object");
                    }
                    p.routes.push((port.to_string(), r.get("when").and_then(Value::as_object).cloned()));
                }
            }
            Some(Flow::Join) => {
                let mode = value("mode").and_then(Value::as_str);
                if value("mode").is_some() && mode != Some("all") && mode != Some("any") {
                    fail!("{id}: mode must be all or any");
                }
                p.join_any = mode == Some("any");
            }
            Some(Flow::ForEach) => {
                if let Some(c) = value("concurrency") {
                    match c.as_f64().filter(|c| c.fract() == 0.0 && *c >= 1.0) {
                        Some(c) => p.concurrency = c as usize,
                        None => fail!("{id}: concurrency must be a whole number from 1"),
                    }
                }
            }
            _ => {}
        }
        if p.kind == NodeKind::Event {
            events.push(plan.nodes.len());
        }
        plan.by_id.insert(p.id.clone(), plan.nodes.len());
        plan.nodes.push(p);
    }
    // Each wire's ends, read once: (from node, from port, to node, to port, side).
    let ends: Vec<Option<(&str, &str, &str, &str, bool)>> = wires
        .iter()
        .map(|w| {
            let (from, to) = (field(w, "from")?, field(w, "to")?);
            fn port(end: &Value) -> &str {
                field(end, "port").and_then(Value::as_str).unwrap_or("")
            }
            Some((field(from, "node")?.as_str()?, port(from), field(to, "node")?.as_str()?, port(to), field(w, "side") == Some(&Value::Bool(true))))
        })
        .collect();
    for &(from, port, to, to_port, side) in ends.iter().flatten() {
        let wire = RawWire { port: port.into(), to: to.into(), to_node: plan.by_id.get(to).copied(), to_port: to_port.into(), side };
        match plan.raw.get_mut(from) {
            Some(list) => list.push(wire),
            None => _ = plan.raw.insert(from.to_string(), vec![wire]),
        }
    }
    if plan.error.is_some() {
        return plan;
    }
    if events.len() != 1 {
        fail!("graph needs exactly one event node, found {}", events.len());
    }
    plan.event = Some(events[0]);

    // ---- wires ----
    let mut data_in: Vec<Vec<(String, Vec<In>)>> = plan.nodes.iter().map(|_| vec![]).collect();
    let mut add_data = |to: usize, port: &str, w: In| match data_in[to].iter_mut().find(|(p, _)| p == port) {
        Some((_, list)) => list.push(w),
        None => data_in[to].push((port.to_string(), vec![w])),
    };
    let mut state_wired = HashSet::new();
    for (w, ends) in wires.iter().zip(&ends) {
        let Some((from_node, from_port, to_node, to_port, side)) = *ends else { fail!("a wire needs from and to") };
        let to = if to_node == STATE_NODE { None } else { plan.by_id.get(to_node).copied() };
        if to_node != STATE_NODE && to.is_none() {
            fail!("a wire ends at {to_node}, which isn't in the graph");
        }
        if from_node == STATE_NODE {
            let Some(to) = to else { fail!("a wire can't go from state to state") };
            if plan.field(from_port).is_none() {
                fail!("no state field called {from_port}");
            }
            add_data(to, to_port, In { from: None, port: from_port.into(), default: field(w, "default").cloned() });
            continue;
        }
        let Some(&from) = plan.by_id.get(from_node) else { fail!("a wire starts at {from_node}, which isn't in the graph") };
        let Some(to) = to else {
            let field = to_port.strip_prefix("set ").unwrap_or("");
            let Some(shared) = plan.field(field).map(|f| f.2) else { fail!("no state field to set at port {}", to_json(to_port)) };
            if !state_wired.insert(field.to_string()) {
                fail!("two wires set state field {field}");
            }
            plan.nodes[from].state_sets.push(StateSet { port: from_port.into(), field: field.into(), shared });
            continue;
        };
        if plan.nodes[from].is_exec_out(from_port) {
            let target = &plan.nodes[to];
            if matches!(target.kind, NodeKind::Value | NodeKind::Event) {
                fail!("{} can't be started by an execution wire", target.id);
            }
            if side && target.flow == Some(Flow::Join) {
                fail!("a side wire can't go into Join {}", target.id);
            }
            let t = ExecTarget { node: to, port: to_port.into(), side };
            let p = &mut plan.nodes[from];
            match p.exec.iter_mut().find(|(port, _)| port == from_port) {
                Some((_, list)) => list.push(t.clone()),
                None => p.exec.push((from_port.to_string(), vec![t.clone()])),
            }
            p.all_exec.push(t);
        } else {
            add_data(to, to_port, In { from: Some(from), port: from_port.into(), default: field(w, "default").cloned() });
        }
    }

    // ---- no execution cycles ----
    let mut colour = vec![0u8; plan.nodes.len()];
    for root in 0..plan.nodes.len() {
        if colour[root] != 0 {
            continue;
        }
        let mut stack = vec![(root, 0usize)];
        colour[root] = 1;
        while let Some(top) = stack.last_mut() {
            let t = plan.nodes[top.0].all_exec.get(top.1).map(|t| t.node);
            top.1 += 1;
            match t {
                None => {
                    colour[top.0] = 2;
                    stack.pop();
                }
                Some(t) if colour[t] == 1 => fail!("execution wires loop through {}", plan.nodes[t].id),
                Some(t) if colour[t] == 0 => {
                    colour[t] = 1;
                    stack.push((t, 0));
                }
                _ => {}
            }
        }
    }

    // ---- For each bodies: every node's chain ----
    plan.nodes[events[0]].reachable = true;
    let mut queue = vec![events[0]];
    let mut qi = 0;
    while qi < queue.len() {
        let at = queue[qi];
        qi += 1;
        let exec = std::mem::take(&mut plan.nodes[at].exec); // held aside while its targets are written; back below
        let (id, flow, own) = (plan.nodes[at].id.clone(), plan.nodes[at].flow, plan.nodes[at].chain.clone());
        if flow == Some(Flow::Collect) && own.is_empty() {
            fail!("Collect {} must be inside a For each", id);
        }
        for (port, list) in &exec {
            let mut chain = own.clone();
            if flow == Some(Flow::ForEach) && port == "each" {
                chain.push(id.clone());
            } else if flow == Some(Flow::Collect) && port == "then" {
                chain.pop();
            }
            for t in list {
                let n = &mut plan.nodes[t.node];
                if !n.reachable {
                    n.reachable = true;
                    n.chain = chain.clone();
                    queue.push(t.node);
                } else if n.chain != chain {
                    fail!("{} is both inside and outside a For each body ({} and {})", n.id, place(&n.chain), place(&chain));
                }
            }
        }
        plan.nodes[at].exec = exec;
    }
    for i in 0..plan.nodes.len() {
        if plan.nodes[i].flow == Some(Flow::Collect) && plan.nodes[i].reachable {
            let around = plan.by_id[plan.nodes[i].chain.last().expect("a reachable Collect is in a body")];
            plan.nodes[around].collects.push(i);
        }
    }

    // ---- value nodes live in the deepest body they read from ----
    fn src_chain(nodes: &mut [NodePlan], data_in: &[Vec<(String, Vec<In>)>], seen: &mut [u8], err: &mut Option<String>, w: &In) -> Option<Vec<String>> {
        let Some(src) = w.from else { return Some(vec![]) };
        if nodes[src].kind == NodeKind::Value {
            return Some(value_chain(nodes, data_in, seen, err, src));
        }
        let s = &nodes[src];
        if !s.reachable {
            return None;
        }
        let mut chain = s.chain.clone();
        if s.flow == Some(Flow::ForEach) && (w.port == "item" || w.port == "index") {
            chain.push(s.id.clone());
        } else if s.flow == Some(Flow::Collect) {
            chain.pop();
        }
        Some(chain)
    }
    fn value_chain(nodes: &mut [NodePlan], data_in: &[Vec<(String, Vec<In>)>], seen: &mut [u8], err: &mut Option<String>, v: usize) -> Vec<String> {
        if seen[v] != 0 {
            if seen[v] == 1 {
                err.get_or_insert(format!("value nodes read each other in a loop through {}", nodes[v].id));
            }
            return nodes[v].chain.clone();
        }
        seen[v] = 1;
        let mut chain: Vec<String> = vec![];
        for w in data_in[v].iter().flat_map(|(_, list)| list) {
            let Some(c) = src_chain(nodes, data_in, seen, err, w) else { continue };
            if is_prefix(&chain, &c) {
                chain = c;
            } else if !is_prefix(&c, &chain) {
                err.get_or_insert(format!("{} reads from two different For each bodies", nodes[v].id));
            }
        }
        nodes[v].chain = chain.clone();
        nodes[v].reachable = true;
        seen[v] = 2;
        chain
    }
    let mut seen = vec![0u8; plan.nodes.len()];
    let mut value_error = None;
    for v in 0..plan.nodes.len() {
        if plan.nodes[v].kind == NodeKind::Value {
            value_chain(&mut plan.nodes, &data_in, &mut seen, &mut value_error, v);
        }
    }
    if let Some(e) = value_error {
        fail!("{e}");
    }

    // ---- refs: each ref input reads node.port through its own wire, from a node that has run by then ----
    let mut ref_error = None;
    let mut readers: Vec<Vec<usize>> = plan.nodes.iter().map(|_| vec![]).collect();
    for (to, ports) in data_in.iter().enumerate() {
        for from in ports.iter().flat_map(|d| d.1.iter()).filter_map(|w| w.from) {
            readers[from].push(to);
        }
    }
    for (i, (p, node)) in plan.nodes.iter().zip(nodes).enumerate() {
        if field(node, "refInputs").and_then(Value::as_array).is_none_or(Vec::is_empty) {
            continue;
        }
        let sources = RefSources {
            wired: |to: &str, from: &str, port: &str| {
                let from = if from == STATE_NODE { None } else { plan.by_id.get(from).copied() };
                data_in[i].iter().any(|(name, list)| name == to && list.iter().any(|w| w.from == from && w.port == port))
            },
            field: |name: &str| plan.field(name).is_some(),
            before: |id: &str| {
                let value = |n: usize| plan.nodes[n].kind == NodeKind::Value;
                plan.by_id.get(id).map(|&s| ref_read_too_early(s, i, plan.nodes.len(), value, |n| plan.nodes[n].all_exec.iter().map(|t| t.node), |n| readers[n].iter().copied()).map(|(r, v)| (plan.nodes[r].id.to_string(), plan.nodes[v].id.to_string())))
            },
        };
        if let Some((_, message)) = ref_problems(&p.id, node, sources).into_iter().next() {
            ref_error = Some(message);
            break;
        }
    }
    if let Some(e) = ref_error {
        fail!("{e}");
    }

    // ---- data wires, with how deep each source is ----
    for to in 0..plan.nodes.len() {
        for (port, list) in &data_in[to] {
            let mut out = Vec::with_capacity(list.len());
            for w in list {
                let c = src_chain(&mut plan.nodes, &data_in, &mut seen, &mut None, w);
                let kind = match w.from {
                    None => WireKind::State,
                    Some(s) if plan.nodes[s].flow == Some(Flow::ForEach) && (w.port == "item" || w.port == "index") => WireKind::Iter,
                    _ => WireKind::Step,
                };
                let depth = c.filter(|c| is_prefix(c, &plan.nodes[to].chain)).map_or(-1, |c| c.len() as i32);
                out.push(DataWire { kind, src: w.from, port: w.port.clone(), default: w.default.clone(), depth });
            }
            plan.nodes[to].data_in.push((port.clone(), out));
        }
    }

    // ---- state sets only from outside every For each ----
    for p in &plan.nodes {
        let depth = p.chain.len() as i32 - (p.flow == Some(Flow::Collect)) as i32;
        if !p.state_sets.is_empty() && depth > 0 {
            let message = format!("state field {} is set inside a For each ({}): set it from a Collect", p.state_sets[0].field, p.id);
            fail!("{message}");
        }
    }

    // ---- what is upstream of each Join ----
    let mut back: Vec<Vec<usize>> = plan.nodes.iter().map(|_| vec![]).collect();
    for (i, p) in plan.nodes.iter().enumerate() {
        for t in p.all_exec.iter().filter(|t| !t.side) {
            back[t.node].push(i);
        }
    }
    for j in 0..plan.nodes.len() {
        if plan.nodes[j].flow != Some(Flow::Join) {
            continue;
        }
        let mut todo = back[j].clone();
        let mut up = HashSet::new();
        while let Some(n) = todo.pop() {
            if up.insert(n) {
                todo.extend(&back[n]);
            }
        }
        plan.nodes[j].upstream = up;
    }
    plan
}

/// Every node a reset of `node` forgets: it, and all that is downstream of it over any wire (not through state).
pub fn downstream(plan: &Plan, node: &str) -> HashSet<String> {
    let mut out = HashSet::from([node.to_string()]);
    let mut todo = vec![node.to_string()];
    while let Some(n) = todo.pop() {
        for w in plan.raw.get(&n).into_iter().flatten() {
            if w.to != STATE_NODE && out.insert(w.to.clone()) {
                todo.push(w.to.clone());
            }
        }
    }
    out
}
