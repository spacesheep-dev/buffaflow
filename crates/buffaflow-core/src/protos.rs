//! Node types from a host's protos: every RPC tagged `(buffaflow.v1.node)` (proto/buffaflow/v1/node.proto) is a type
//! named for the method ("acme.v1.TicketService.OpenTicket"). Its inputs are the request's fields and its outputs the
//! response's, each named as Connect's JSON names it, typed as the proto types it ("string", "int64", "list<string>",
//! "acme.v1.Ticket"; an enum is a "choice" of its values), and described by its comment's first sentence. A message
//! port lists its fields, so the editor can open it. Read from buf's JSON descriptor set (`buf build -o set.json`);
//! nothing here parses a .proto.
use crate::check::CHOICE;
use crate::contract::{NodeKind, NodeTypeInfo, PortChoice, PortSpec};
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
        p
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
                _ => {
                    if seen.len() < FIELDS_DEPTH && !seen.iter().any(|s| s == type_name) {
                        p.fields = Some(self.ports(type_name, seen)).filter(|f| !f.is_empty());
                    }
                    Some(type_name.trim_start_matches('.').into())
                }
            },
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
    for file in list(&set["file"]) {
        for service in list(&file["service"]) {
            for method in list(&service["method"]) {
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
    out
}
