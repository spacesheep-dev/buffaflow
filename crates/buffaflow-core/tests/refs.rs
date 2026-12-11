//! `{{ node.port }}` refs: the cases of packages/core/test/check.test.ts and refs.test.ts (refsIn), with their words.
use buffaflow_core::testing::test_node_type;
use buffaflow_core::{check_graph, compile, refs_in};
use buffaflow_core::json::{json, Value};

fn types(name: &str) -> Option<buffaflow_core::NodeTypeInfo> {
    test_node_type(None, name)
}
fn n(id: &str, ty: &str, more: Value) -> Value {
    let mut node = json!({ "id": id, "type": ty });
    node.as_object_mut().unwrap().extend(more.as_object().cloned().unwrap_or_default());
    node
}
fn a(id: &str) -> Value {
    n(id, "test.action", json!({}))
}
/// "a.out" to "b.a.out": the first dot ends the source node, the next the target node.
fn w(from: &str, to: &str) -> Value {
    let (f, t) = (from.split_once('.').unwrap(), to.split_once('.').unwrap());
    json!({ "from": { "node": f.0, "port": f.1 }, "to": { "node": t.0, "port": t.1 } })
}
fn g(mut nodes: Vec<Value>, wires: Vec<Value>) -> Value {
    nodes.insert(0, n("ev", "test.event", json!({})));
    json!({ "version": "1", "nodes": nodes, "wires": wires, "state": [{ "name": "count", "type": "number" }] })
}
fn refs(names: &[&str]) -> Value {
    let text: Vec<String> = names.iter().map(|r| format!("{{{{ {r} }}}}")).collect();
    json!({ "values": { "text": text.join(" and ") }, "refInputs": names.iter().map(|name| json!({ "name": name })).collect::<Vec<_>>() })
}
/// (severity, port, message) of every problem, and compile's error.
fn both(graph: &Value) -> (Vec<(String, String, String)>, Option<String>) {
    let problems = check_graph(graph, &types).into_iter().map(|p| (p.severity, p.port.unwrap_or_default(), p.message)).collect();
    (problems, compile(graph, &types).error)
}
fn error(port: &str, message: &str) -> (Vec<(String, String, String)>, Option<String>) {
    (vec![("error".into(), port.into(), message.into())], Some(message.into()))
}

#[test]
fn every_way_a_ref_input_is_wrong_is_checks_error_and_compiles() {
    let b = |name: &str| n("b", "test.action", json!({ "refInputs": [{ "name": name }] }));
    let line = vec![w("ev.then", "a.run"), w("a.then", "b.run")];
    assert_eq!(both(&g(vec![a("a"), b("nodot")], line.clone())), error("nodot", "b: ref input \"nodot\" must be node.port"));
    assert_eq!(both(&g(vec![a("a"), b("gone.out")], line.clone())), error("gone.out", "b: {{ gone.out }} reads gone, which isn't in the graph"));
    assert_eq!(both(&g(vec![a("a"), b("state.nope")], line.clone())), error("state.nope", "b: {{ state.nope }} reads state field nope, which isn't in the graph"));
    assert_eq!(both(&g(vec![a("a"), b("a.out")], line)), error("a.out", "b: {{ a.out }} needs a wire from a.out"));
    // b runs first and a after it: a.out has no value when b fills in its text
    let after = g(vec![a("a"), n("b", "test.action", refs(&["a.out"]))], vec![w("ev.then", "b.run"), w("b.then", "a.run"), w("a.out", "b.a.out")]);
    assert_eq!(both(&after), error("a.out", "b: {{ a.out }} reads a, which doesn't run before b"));
    // side by side isn't before either
    let wires = vec![w("ev.then", "p.run"), w("p.one", "a.run"), w("p.two", "b.run"), w("a.out", "b.a.out")];
    let side = g(vec![n("p", "flow.parallel", json!({})), a("a"), n("b", "test.action", refs(&["a.out"]))], wires);
    assert_eq!(both(&side), error("a.out", "b: {{ a.out }} reads a, which doesn't run before b"));
}

#[test]
fn a_ref_checks_clean_when_its_source_runs_before_it_and_is_wired_in() {
    let wires = vec![w("ev.then", "a.run"), w("a.then", "b.run"), w("a.out", "b.a.out"), w("v.out", "b.v.out"), w("state.count", "b.state.count")];
    let graph = g(vec![a("a"), n("v", "test.value", json!({})), n("b", "test.action", refs(&["a.out", "v.out", "state.count"]))], wires);
    assert_eq!(both(&graph), (vec![], None));
}

#[test]
fn a_ref_with_no_wire_is_an_error_that_compile_takes_and_wired_it_is_clean() {
    let graph = g(vec![a("a"), n("b", "test.action", json!({ "values": { "text": "Hi {{ a.out }}" } }))], vec![w("ev.then", "a.run"), w("a.then", "b.run")]);
    assert_eq!(both(&graph), (vec![("error".into(), "a.out".into(), "b: {{ a.out }} has no wire, so it fills in empty".into())], None));
    let wired = g(vec![a("a"), n("b", "test.action", json!({ "values": { "text": "Hi {{ a.out }}" }, "refInputs": [{ "name": "a.out" }] }))], vec![w("ev.then", "a.run"), w("a.then", "b.run"), w("a.out", "b.a.out")]);
    assert_eq!(both(&wired), (vec![], None));
    // a ref input that is listed with no wire is one problem, in compile's words
    let listed = g(vec![a("a"), n("b", "test.action", json!({ "values": { "text": "Hi {{ a.out }}" }, "refInputs": [{ "name": "a.out" }] }))], vec![w("ev.then", "a.run"), w("a.then", "b.run")]);
    let (problems, compiled) = both(&listed);
    assert_eq!(problems, vec![("error".into(), "a.out".into(), "b: {{ a.out }} needs a wire from a.out".into())]);
    assert_eq!(compiled.as_deref(), Some("b: {{ a.out }} needs a wire from a.out"));
    // {{ port }} is the node's own input, not a ref: nothing to wire
    let own = g(vec![a("a"), n("b", "test.action", json!({ "values": { "text": "Hi {{ name }}" } }))], vec![w("ev.then", "a.run"), w("a.then", "b.run")]);
    assert!(!both(&own).0.iter().any(|p| p.2.ends_with("fills in empty")), "{:?}", both(&own));
}

#[test]
fn refs_in_reads_node_port_refs_from_text_values_each_once() {
    let node = json!({ "id": "b", "type": "t", "values": { "text": "{{ a.out }} {{a.out}} {{ name }} {{ ev.who }}", "n": 3, "deep": { "t": "{{ a.x }}" } } });
    let found = refs_in(&node);
    assert_eq!(found.iter().map(|r| r.name).collect::<Vec<_>>(), ["a.out", "ev.who", "a.x"]);
    assert_eq!((found[0].node, found[0].port), ("a", "out"));
}

#[test]
fn refs_in_reads_the_texts_at_any_depth_of_an_object_or_list_value_and_never_a_key() {
    let node = json!({ "id": "b", "type": "t", "values": { "body": { "{{ k.ey }}": "x", "title": "Re: {{ a.out.title }}", "tags": ["{{ ev.who }}", 3, [{ "deep": "{{ a.n }}" }]] }, "list": ["{{ a.out }}", null] } });
    assert_eq!(refs_in(&node).iter().map(|r| r.name).collect::<Vec<_>>(), ["a.out", "ev.who", "a.n"]);
}

#[test]
fn a_nested_ref_to_a_node_that_isnt_there_is_a_problem() {
    let values = json!({ "body": { "title": "{{ a.out.title }}", "tags": ["{{ gone.out }}"] } });
    let wires = || vec![w("ev.then", "a.run"), w("a.then", "b.run"), w("a.out", "b.a.out")];
    let graph = g(vec![a("a"), n("b", "test.action", json!({ "values": values, "refInputs": [{ "name": "a.out" }] }))], wires());
    assert_eq!(both(&graph), (vec![("error".into(), "gone.out".into(), "b: {{ gone.out }} has no wire, so it fills in empty".into())], None));
    let graph = g(vec![a("a"), n("b", "test.action", json!({ "values": values, "refInputs": [{ "name": "a.out" }, { "name": "gone.out" }] }))], wires());
    let (problems, compiled) = both(&graph);
    assert!(problems.contains(&("error".into(), "gone.out".into(), "b: {{ gone.out }} reads gone, which isn't in the graph".into())), "{problems:?}");
    assert!(compiled.is_some(), "compile refuses it too");
}

#[test]
fn refs_with_a_path_share_the_ports_ref_input_and_are_not_a_ref_inputs_name() {
    let node = json!({ "id": "b", "type": "t", "values": { "text": "{{ a.out.title }} by {{ a.out.who.name }}", "whole": "{{ a.out }}" } });
    let found = refs_in(&node);
    assert_eq!(found.iter().map(|r| (r.name, r.node, r.port)).collect::<Vec<_>>(), [("a.out", "a", "out")]);
    let wires = vec![w("ev.then", "a.run"), w("a.then", "b.run"), w("a.out", "b.a.out")];
    let b = json!({ "values": { "text": "{{ a.out.title }}", "more": "{{ a.out.who }}" }, "refInputs": [{ "name": "a.out" }] });
    assert_eq!(both(&g(vec![a("a"), n("b", "test.action", b)], wires.clone())), (vec![], None));
    let b = n("b", "test.action", json!({ "refInputs": [{ "name": "a.out.title" }] }));
    assert_eq!(both(&g(vec![a("a"), b], wires[..2].to_vec())), error("a.out.title", "b: ref input \"a.out.title\" must be node.port"));
}

/// A value node has no place of its own: it is worked out where each step that reads it runs (semantics.md, 3), so
/// its refs are judged against those steps, through value readers too.
#[test]
fn a_value_nodes_ref_is_judged_by_the_steps_that_read_it() {
    let v = |id: &str, names: &[&str]| n(id, "test.value", refs(names));
    // read by b, after a: a.out has a value whenever v is worked out
    let line = || vec![w("ev.then", "a.run"), w("a.then", "b.run"), w("a.out", "v.a.out")];
    let read = g(vec![a("a"), v("v", &["a.out"]), a("b")], [line(), vec![w("v.out", "b.in")]].concat());
    assert_eq!(both(&read), (vec![], None));
    // through another value node to the step behind it
    let through = g(vec![a("a"), v("v", &["a.out"]), v("u", &["v.out"]), a("b")], [line(), vec![w("v.out", "u.v.out"), w("u.out", "b.in")]].concat());
    assert_eq!(both(&through), (vec![], None));
    // inside a For each: the body step reads v, and the For each has run by then
    let wires = vec![w("ev.then", "each.run"), w("each.each", "body.run"), w("each.item", "v.each.item"), w("v.out", "body.in")];
    let each = g(vec![n("each", "flow.for_each", json!({ "values": { "items": [1, 2] } })), v("v", &["each.item"]), a("body")], wires);
    assert_eq!(both(&each), (vec![], None));
    // nothing reads v: it is never worked out, so only "nothing reads" is said
    let unread = g(vec![a("a"), v("v", &["a.out"])], vec![w("ev.then", "a.run"), w("a.out", "v.a.out")]);
    assert_eq!(both(&unread).0, vec![("warning".into(), String::new(), "nothing reads v".into())]);
    assert_eq!(both(&unread).1, None);
}

#[test]
fn a_value_nodes_ref_is_still_refused_when_a_step_that_reads_it_runs_before_its_source() {
    let v = n("v", "test.value", refs(&["a.out"]));
    // b reads v, and b runs first
    let early = g(vec![a("a"), v.clone(), a("b")], vec![w("ev.then", "b.run"), w("b.then", "a.run"), w("a.out", "v.a.out"), w("v.out", "b.in")]);
    assert_eq!(both(&early), error("a.out", "v: {{ a.out }} reads a, which doesn't run before b, which reads v"));
    // one reader after a and one before it: every reader counts
    let wires = vec![w("ev.then", "b.run"), w("b.then", "a.run"), w("a.then", "c.run"), w("a.out", "v.a.out"), w("v.out", "b.in"), w("v.out", "c.in")];
    let mixed = g(vec![a("a"), v, a("b"), a("c")], wires);
    assert_eq!(both(&mixed), error("a.out", "v: {{ a.out }} reads a, which doesn't run before b, which reads v"));
    // through another value node: b reads u, which reads v, and b runs first
    let wires = vec![w("ev.then", "b.run"), w("b.then", "a.run"), w("a.out", "v.a.out"), w("v.out", "u.v.out"), w("u.out", "b.in")];
    let chain = g(vec![a("a"), n("v", "test.value", refs(&["a.out"])), n("u", "test.value", refs(&["v.out"])), a("b")], wires);
    assert_eq!(both(&chain), error("a.out", "v: {{ a.out }} reads a, which doesn't run before b, which reads v through u"));
}
