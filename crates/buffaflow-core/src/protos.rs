//! Node types from a host's protos: every RPC tagged `(buffaflow.v1.node)` (proto/buffaflow/v1/node.proto) is a type
//! named for the method ("acme.v1.TicketService.OpenTicket"). Its inputs are the request's fields and its outputs the
//! response's, each named as Connect's JSON names it, typed as the proto types it ("string", "int64", "list<string>",
//! "acme.v1.Ticket"; an enum is a "choice" of its values), and described by its comment's first sentence. A message
//! port lists its fields, so the editor can open it. Read from buf's JSON descriptor set (`buf build -o set.json`);
//! nothing here parses a .proto.
//!
//! A message with `(google.api.resource)` tagged `(buffaflow.v1.value)` is a value node type named for the message: its
//! inputs are its pattern's parents and itself, and its output is its full name ("boards/b1/columns/todo"), which the
//! engine makes (contract's Resource). A resource's value is typed "string<acme.dev/Column>", as is a string field with
//! `(google.api.resource_reference)` to it, and a ref message (one whose field references it: `BoardRef {id}`), which the
//! runner sends and reads as that message (RefShape).
use crate::check::CHOICE;
use crate::contract::{json_name, NodeKind, NodeTypeInfo, PortChoice, PortSpec, Resource};
use crate::json::{json, Value};
use std::collections::HashMap;

/// A port's description: its comment's first sentence, cut to this many characters.
pub const DESCRIPTION_MAX: usize = 80;
/// How deep a message port opens into its fields. A message inside itself stops there.
const FIELDS_DEPTH: usize = 3;

/// The descriptor set's messages and enums by full name (".acme.v1.Ticket"), and every comment, by file and path.
#[derive(Default)]
struct Protos<'a> {
    messages: HashMap<String, (&'a Value, usize, Vec<i64>)>,
    enums: HashMap<String, (&'a Value, usize, Vec<i64>)>,
    comments: HashMap<(usize, Vec<i64>), &'a str>,
    /// Resources by type ("acme.dev/Column"): the message (".acme.v1.Column") and the resource.
    resources: HashMap<String, (String, Resource)>,
}

/// How a ref message carries a resource's full name: `BoardRef {id}` for "boards/b1", and for a child, each parent in a
/// field named for its variable (a string id, or the parent's own ref message).
#[derive(Clone, Debug, PartialEq)]
pub struct RefShape {
    pub resource: Resource,
    /// The field that holds the resource's own id, as JSON names it.
    pub own: String,
    /// Each parent the message holds: its variable, its field as JSON names it, and its ref message's shape if a message.
    pub parents: Vec<(String, String, Option<RefShape>)>,
}

impl RefShape {
    /// The message for a full name ("boards/b1" → {"id": "b1"}); a bare id is taken as the resource's own. None: it
    /// isn't a name of this resource.
    pub fn to_message(&self, name: &str) -> Option<Value> {
        let vars = self.resource.vars();
        let found = match self.resource.parse(name) {
            Some(found) => found,
            None if !name.contains('/') && !name.is_empty() => vec![(*vars.last()?, name)],
            None => return None,
        };
        let value = |var: &str| found.iter().find(|(k, _)| *k == var).map(|(_, v)| v.to_string());
        let mut out = json!({});
        out[self.own.as_str()] = value(vars.last()?)?.into();
        for (var, field, shape) in &self.parents {
            let v = match shape {
                Some(shape) => self.resource.up_to(var).fill(value).and_then(|parent| shape.to_message(&parent)),
                None => value(var).map(Value::from),
            };
            if let Some(v) = v {
                out[field.as_str()] = v;
            }
        }
        Some(out)
    }
    /// The full name a message of this shape holds. None: a part of it is missing.
    pub fn to_name(&self, message: &Value) -> Option<String> {
        let mut values: Vec<(String, String)> = vec![];
        for (var, field, shape) in &self.parents {
            match shape {
                Some(shape) => {
                    let parent = shape.to_name(&message[field.as_str()])?;
                    values.extend(self.resource.up_to(var).parse(&parent)?.into_iter().map(|(k, v)| (k.to_string(), v.to_string())));
                }
                None => values.push((var.clone(), message[field.as_str()].as_str()?.to_string())),
            }
        }
        values.push((self.resource.vars().last()?.to_string(), message[self.own.as_str()].as_str()?.to_string()));
        self.resource.fill(|var| values.iter().find(|(k, _)| k == var).map(|(_, v)| v.clone()))
    }
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

/// A proto enum value's own name, as the contract says it: "NODE_KIND_VALUE" → "value".
fn short(v: &Value, prefix: &str) -> Option<String> {
    v.as_str()?.strip_prefix(prefix).map(str::to_ascii_lowercase)
}

/// A comment's first sentence, on one line, without its full stop, and cut to DESCRIPTION_MAX at a word.
pub fn first_sentence(text: &str) -> Option<String> {
    let words = text.split_whitespace().collect::<Vec<_>>().join(" ");
    // a sentence ends at ". " before a capital: "e.g. \"x\"" goes on
    let end = words.match_indices(". ").find(|(i, _)| words[i + 2..].starts_with(|c: char| c.is_ascii_uppercase())).map_or(words.len(), |(i, _)| i + 1);
    let s = words[..end].trim_end_matches('.');
    if s.chars().count() <= DESCRIPTION_MAX {
        return Some(s.to_string()).filter(|s| !s.is_empty());
    }
    let cut: String = s.chars().take(DESCRIPTION_MAX - 1).collect();
    Some(format!("{}…", cut[..cut.rfind(' ').unwrap_or(cut.len())].trim_end_matches([',', ';', ':'])))
}

impl<'a> Protos<'a> {
    fn new(set: &'a Value) -> Self {
        let mut p = Protos::default();
        for (f, file) in list(&set["file"]).iter().enumerate() {
            for l in list(&file["sourceCodeInfo"]["location"]) {
                if let Some(text) = l["leadingComments"].as_str().or(l["trailingComments"].as_str()) {
                    p.comments.insert((f, list(&l["path"]).iter().filter_map(Value::as_i64).collect()), text);
                }
            }
            let scope = file["package"].as_str().map_or(String::new(), |p| format!(".{p}"));
            // a file's messages are at path [4, i] and its enums at [5, i]; a message's own at [.., 3, i] and [.., 4, i]
            p.walk(f, &scope, &file["messageType"], &file["enumType"], &[], (4, 5));
        }
        for (name, (m, _, _)) in &p.messages {
            let r = &m["options"]["[google.api.resource]"];
            if let (Some(ty), Some(pattern)) = (r["type"].as_str(), list(&r["pattern"]).first().and_then(Value::as_str)) {
                p.resources.insert(ty.into(), (name.clone(), Resource { ty: ty.into(), pattern: pattern.into() }));
            }
        }
        p
    }
    /// The resource a ref message carries: a message that isn't itself a resource, with a field referencing one.
    fn ref_of(&self, message: &str) -> Option<RefShape> {
        let (m, _, _) = self.messages.get(message)?;
        if m["options"].get("[google.api.resource]").is_some() {
            return None;
        }
        let fields = list(&m["field"]);
        let json = |f: &Value| f["jsonName"].as_str().or(f["name"].as_str()).unwrap_or("").to_string();
        let own = fields.iter().find(|f| f["type"] == "TYPE_STRING" && f["options"]["[google.api.resource_reference]"]["type"].is_string())?;
        let (_, resource) = self.resources.get(own["options"]["[google.api.resource_reference]"]["type"].as_str()?)?;
        let vars = resource.vars();
        let parents = vars[..vars.len() - 1].iter().filter_map(|var| {
            let f = fields.iter().find(|f| f["name"] == *var)?;
            let shape = match f["type"].as_str()? {
                "TYPE_STRING" => None,
                "TYPE_MESSAGE" => Some(self.ref_of(f["typeName"].as_str()?)?),
                _ => return None,
            };
            Some((var.to_string(), json(f), shape))
        });
        Some(RefShape { resource: resource.clone(), own: json(own), parents: parents.collect() })
    }
    /// The type of a resource's value: "string<acme.dev/Column>".
    fn resource_type(ty: &str) -> String {
        format!("string<{ty}>")
    }
    /// The resource a pattern's part names ("boards/{board}"), if the set has it.
    fn resource_at(&self, pattern: &str) -> Option<&Resource> {
        self.resources.values().map(|r| &r.1).find(|r| r.pattern == pattern)
    }
    fn walk(&mut self, f: usize, scope: &str, messages: &'a Value, enums: &'a Value, path: &[i64], (m_at, e_at): (i64, i64)) {
        for (i, e) in list(enums).iter().enumerate() {
            self.enums.insert(format!("{scope}.{}", e["name"].as_str().unwrap_or("")), (e, f, [path, &[e_at, i as i64]].concat()));
        }
        for (i, m) in list(messages).iter().enumerate() {
            let name = format!("{scope}.{}", m["name"].as_str().unwrap_or(""));
            let at = [path, &[m_at, i as i64]].concat();
            self.walk(f, &name, &m["nestedType"], &m["enumType"], &at, (3, 4));
            self.messages.insert(name, (m, f, at));
        }
    }
    fn says(&self, f: usize, path: &[i64]) -> Option<String> {
        self.comments.get(&(f, path.to_vec())).and_then(|t| first_sentence(t))
    }

    /// A message's fields as ports. `seen`: the messages this one is inside, which aren't opened again.
    fn ports(&self, message: &str, seen: &mut Vec<String>) -> Vec<PortSpec> {
        let Some((m, f, at)) = self.messages.get(message) else { return vec![] };
        seen.push(message.into());
        let ports = list(&m["field"]).iter().enumerate().map(|(i, field)| self.port(field, *f, &[at.as_slice(), &[2, i as i64]].concat(), seen)).collect();
        seen.pop();
        ports
    }

    fn port(&self, field: &Value, f: usize, path: &[i64], seen: &mut Vec<String>) -> PortSpec {
        let type_name = field["typeName"].as_str().unwrap_or("");
        let mut p = PortSpec { name: field["jsonName"].as_str().or(field["name"].as_str()).unwrap_or("").into(), description: self.says(f, path), ..Default::default() };
        let message = self.messages.get(type_name).map(|m| m.0);
        let map = message.is_some_and(|m| m["options"]["mapEntry"] == Value::Bool(true));
        p.ty = match field["type"].as_str().unwrap_or("") {
            "TYPE_ENUM" => {
                let e = self.enums.get(type_name);
                let values = e.map_or(&[][..], |e| list(&e.0["value"]));
                // "PRIORITY_HIGH" is offered as "high": the enum's own prefix comes off
                let prefix = values.iter().filter_map(|v| v["name"].as_str()).find_map(|n| n.strip_suffix("UNSPECIFIED")).unwrap_or("");
                let choice = |(i, v): (usize, &Value)| {
                    let value = v["name"].as_str().unwrap_or("").to_string();
                    let label = value.strip_prefix(prefix).unwrap_or(&value).to_ascii_lowercase().replace('_', " ");
                    let detail = e.and_then(|e| self.says(e.1, &[e.2.as_slice(), &[2, i as i64]].concat()));
                    (v["number"].as_i64().unwrap_or(0) != 0).then_some(PortChoice { value, label, detail, ..Default::default() })
                };
                p.choices = Some(values.iter().enumerate().filter_map(choice).collect());
                Some(CHOICE.into())
            }
            "TYPE_MESSAGE" if map => Some("object".into()),
            "TYPE_MESSAGE" => match type_name.strip_prefix(".google.protobuf.") {
                Some("Timestamp" | "Duration" | "FieldMask") => Some("string".into()),
                Some("Struct" | "Empty") => Some("object".into()),
                Some("ListValue") => Some("list".into()),
                Some("Value" | "Any") => None,
                Some(w) if w.ends_with("Value") => Some(w.trim_end_matches("Value").to_ascii_lowercase()),
                _ if self.ref_of(type_name).is_some() => self.ref_of(type_name).map(|r| Self::resource_type(&r.resource.ty)),
                _ => {
                    if seen.len() < FIELDS_DEPTH && !seen.iter().any(|s| s == type_name) {
                        p.fields = Some(self.ports(type_name, seen)).filter(|f| !f.is_empty());
                    }
                    Some(type_name.trim_start_matches('.').into())
                }
            },
            "TYPE_STRING" => {
                let r = &field["options"]["[google.api.resource_reference]"];
                let child = r["childType"].as_str().and_then(|c| self.resources.get(c)).and_then(|(_, c)| {
                    // a parent of the child: the resource its pattern names above it
                    let vars = c.vars();
                    self.resource_at(&c.up_to(vars.get(vars.len().checked_sub(2)?)?).pattern).map(|r| r.ty.as_str())
                });
                Some(r["type"].as_str().or(child).map_or("string".into(), Self::resource_type))
            }
            t => t.strip_prefix("TYPE_").map(str::to_ascii_lowercase),
        };
        if field["label"] == "LABEL_REPEATED" && !map {
            p.ty = Some(p.ty.map_or("list".into(), |t| format!("list<{t}>")));
        }
        p.required = list(&field["options"]["[google.api.field_behavior]"]).iter().any(|b| b == "REQUIRED");
        p
    }
}

/// A node type for every method of the set tagged `(buffaflow.v1.node)`, in the set's order. An action starts at "run"
/// and goes on at "then" or "failed"; a value has no execution ports. Set `--exclude-imports` aside: a message from a
/// file that isn't in the set is a type with no fields.
pub fn node_types_from(set: &Value) -> Vec<NodeTypeInfo> {
    let p = Protos::new(set);
    let mut out = Vec::new();
    for (f, file) in list(&set["file"]).iter().enumerate() {
        for (si, service) in list(&file["service"]).iter().enumerate() {
            for (mi, method) in list(&service["method"]).iter().enumerate() {
                let Some(o) = method["options"].get("[buffaflow.v1.node]") else { continue };
                let name = [&file["package"], &service["name"], &method["name"]].iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(".");
                let kind = match short(&o["kind"], "NODE_KIND_").as_deref() {
                    Some("value") => NodeKind::Value,
                    Some("event") => NodeKind::Event,
                    _ => NodeKind::Action,
                };
                let exec = |names: &[&str]| names.iter().map(|n| PortSpec { name: n.to_string(), execution: true, ..Default::default() }).collect::<Vec<_>>();
                let (mut inputs, mut outputs) = match kind {
                    NodeKind::Action => (exec(&["run"]), exec(&["then", "failed"])),
                    NodeKind::Event => (vec![], exec(&["then"])),
                    _ => (vec![], vec![]),
                };
                inputs.extend(p.ports(method["inputType"].as_str().unwrap_or(""), &mut vec![]));
                outputs.extend(p.ports(method["outputType"].as_str().unwrap_or(""), &mut vec![]));
                let may_wait: Vec<Value> = list(&o["mayWait"]).iter().map(|w| match &w["timeout"] {
                    Value::Null => json!({ "on": short(&w["on"], "GRAPH_WAIT_ON_") }),
                    timeout => json!({ "on": short(&w["on"], "GRAPH_WAIT_ON_"), "timeout": timeout.clone() }),
                }).collect();
                out.push(NodeTypeInfo {
                    title: o["title"].as_str().or(method["name"].as_str()).map(String::from),
                    // a method is at [6, service, 2, method]
                    description: p.says(f, &[6, si as i64, 2, mi as i64]),
                    effect: short(&o["effect"], "NODE_EFFECT_"),
                    group: o["group"].as_str().map(String::from),
                    may_wait: Some(may_wait.into()).filter(|w: &Value| w.as_array().is_some_and(|w| !w.is_empty())),
                    name,
                    kind,
                    inputs,
                    outputs,
                    ..Default::default()
                });
            }
        }
    }
    for file in list(&set["file"]) {
        let scope = file["package"].as_str().map_or(String::new(), |p| format!(".{p}"));
        for m in list(&file["messageType"]) {
            let Some(o) = m["options"].get("[buffaflow.v1.value]") else { continue };
            let message = format!("{scope}.{}", m["name"].as_str().unwrap_or(""));
            let Some((_, r)) = p.resources.values().find(|(name, _)| *name == message) else { continue };
            let vars = r.vars();
            let Some((own, parents)) = vars.split_last() else { continue };
            // each parent is the resource its pattern names above it; its description is that message's
            let port = |var: &str, resource: Option<&Resource>| {
                let said = resource.and_then(|r| p.resources.get(&r.ty)).and_then(|(m, _)| p.messages.get(m)).and_then(|(_, f, at)| p.says(*f, at));
                PortSpec { name: json_name(var), ty: Some(resource.map_or("string".into(), |r| Protos::resource_type(&r.ty))), required: true, description: said, ..Default::default() }
            };
            let mut inputs: Vec<PortSpec> = parents.iter().map(|var| port(var, p.resource_at(&r.up_to(var).pattern))).collect();
            // its own id is the node's setting (picked or typed, never wired); its parents stay ports, to wire
            inputs.push(PortSpec { setting: true, ..port(own, Some(r)) });
            let output = PortSpec { required: false, ..port(own, Some(r)) };
            out.push(NodeTypeInfo {
                name: message.trim_start_matches('.').into(),
                kind: NodeKind::Value,
                title: o["title"].as_str().or(m["name"].as_str()).map(String::from),
                description: p.messages.get(&message).and_then(|(_, f, at)| p.says(*f, at)),
                effect: Some("reads".into()),
                group: o["group"].as_str().map(String::from),
                inputs,
                outputs: vec![output],
                resource: Some(r.clone()),
                ..Default::default()
            });
        }
    }
    out
}

/// Each type's ref-message ports, inputs then outputs: (port, its shape).
pub type RefPorts = HashMap<String, (Vec<(String, RefShape)>, Vec<(String, RefShape)>)>;

/// The ports of each type from protos whose message is a ref message (`BoardRef`), inputs then outputs: the runner sends
/// such an input's full name as its message, and reads such an output's message back as a full name.
pub fn ref_ports(set: &Value) -> RefPorts {
    let p = Protos::new(set);
    let shapes = |message: &str| -> Vec<(String, RefShape)> {
        let Some((m, _, _)) = p.messages.get(message) else { return vec![] };
        let one = |f: &Value| Some((f["jsonName"].as_str().or(f["name"].as_str())?.to_string(), p.ref_of(f["typeName"].as_str()?)?));
        list(&m["field"]).iter().filter(|f| f["type"] == "TYPE_MESSAGE").filter_map(one).collect()
    };
    let mut out = HashMap::new();
    for file in list(&set["file"]) {
        for service in list(&file["service"]) {
            for method in list(&service["method"]).iter().filter(|m| m["options"].get("[buffaflow.v1.node]").is_some()) {
                let name = [&file["package"], &service["name"], &method["name"]].iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(".");
                let (inputs, outputs) = (shapes(method["inputType"].as_str().unwrap_or("")), shapes(method["outputType"].as_str().unwrap_or("")));
                if !inputs.is_empty() || !outputs.is_empty() {
                    out.insert(name, (inputs, outputs));
                }
            }
        }
    }
    out
}
