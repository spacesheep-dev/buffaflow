//! Types that don't fit: the cases of packages/core/test/check.test.ts, with their words. A save refuses them
//! (check_graph's error); compile still takes them, so a run already going isn't failed.
use buffaflow_core::testing::test_node_type;
use buffaflow_core::{check_graph, compile, is_extra_exec_out, is_not_a_choice, is_type_mismatch, types_fit, GraphProblem, NodeTypeInfo};
use buffaflow_core::json::{json, Value};

fn n(id: &str, ty: &str, values: Value) -> Value {
    json!({ "id": id, "type": ty, "values": values })
}
/// "a.out" to "b.in": the first dot ends the node.
fn w(from: &str, to: &str) -> Value {
    let (f, t) = (from.split_once('.').unwrap(), to.split_once('.').unwrap());
    json!({ "from": { "node": f.0, "port": f.1 }, "to": { "node": t.0, "port": t.1 } })
}
fn g(mut nodes: Vec<Value>, wires: Vec<Value>) -> Value {
    nodes.insert(0, json!({ "id": "ev", "type": "test.event" }));
    json!({ "version": "1", "nodes": nodes, "wires": wires, "state": [{ "name": "count", "type": "number" }] })
}
fn typed() -> Value {
    json!({
        "t.typed": {
            "inputs": [{ "name": "run", "execution": true }, { "name": "to", "type": "string", "required": true }, { "name": "n", "type": "number" }],
            "outputs": [{ "name": "then", "execution": true }, { "name": "text", "type": "string" }, { "name": "n", "type": "number" }],
        },
        "s.find": { "kind": "action", "inputs": [{ "name": "run", "execution": true }], "outputs": [{ "name": "then", "execution": true }, { "name": "id", "type": "string" }, { "name": "session", "type": "session" }, { "name": "raw", "type": "json" }, { "name": "loose" }] },
        "s.message": { "kind": "action", "inputs": [{ "name": "run", "execution": true }, { "name": "session", "type": "session" }], "outputs": [{ "name": "then", "execution": true }] },
        "c.src": { "kind": "action", "inputs": [{ "name": "run", "execution": true }], "outputs": [{ "name": "then", "execution": true }, { "name": "id", "type": "string" }, { "name": "n", "type": "number" }] },
        "c.call": { "kind": "action", "inputs": [
            { "name": "run", "execution": true },
            { "name": "integration", "type": "choice", "choices": [{ "value": "stripe", "label": "Stripe" }, { "value": "github", "label": "GitHub" }] },
            { "name": "table", "type": "choice", "choices": [{ "value": "charges", "label": "Charges", "for": { "port": "integration", "value": "stripe" } }, { "value": "issues", "label": "Issues", "for": { "port": "integration", "value": "github" } }] },
            { "name": "later", "type": "choice" },
            { "name": "session", "type": "session", "choices": [{ "value": "stripe", "label": "Stripe" }, { "value": "github", "label": "GitHub" }] },
        ], "outputs": [{ "name": "then", "execution": true }] },
        // a value node whose own value is a setting, under a parent that stays a port
        "v.column": { "kind": "value", "inputs": [{ "name": "board", "type": "string" }, { "name": "column", "type": "string", "required": true, "setting": true }], "outputs": [{ "name": "column", "type": "string" }] },
    })
}
fn check(graph: &Value) -> (Vec<GraphProblem>, Option<String>) {
    let extra = typed();
    let types = |name: &str| -> Option<NodeTypeInfo> { test_node_type(Some(&extra), name) };
    (check_graph(graph, &types), compile(graph, &types).error)
}

#[test]
fn ports_a_type_doesnt_have_and_types_that_dont_fit() {
    let graph = g(
        vec![n("a", "t.typed", json!({ "to": "x" })), n("b", "t.typed", json!({ "to": "x" }))],
        vec![w("ev.then", "a.run"), w("a.then", "b.go"), w("a.text", "b.n"), w("a.nope", "b.to"), w("a.n", "b.run")],
    );
    let (problems, error) = check(&graph);
    let said: Vec<_> = problems.iter().map(|p| (p.wire.as_deref().unwrap_or(""), p.severity.as_str(), p.message.as_str())).collect();
    assert_eq!(
        said,
        [
            ("a.then->b.go", "warning", "b has no input called go"),
            ("a.text->b.n", "error", "a.text gives string, but b.n takes number"),
            ("a.nope->b.to", "warning", "a has no output called nope"),
            ("a.n->b.run", "warning", "a.n is a value, but b.run starts the node: use an execution output"),
        ]
    );
    // two declared types that don't fit refuse a save, but a run already going (or an old saved workflow) still runs
    assert_eq!(problems.iter().filter(|p| is_type_mismatch(p)).map(|p| p.wire.as_deref().unwrap_or("")).collect::<Vec<_>>(), ["a.text->b.n"]);
    assert_eq!(error, None);
}

#[test]
fn a_string_wired_into_a_session_port_is_refused_at_save_untyped_any_and_json_still_fit_it() {
    let via = |port: &str| g(vec![n("f", "s.find", json!({})), n("m", "s.message", json!({}))], vec![w("ev.then", "f.run"), w("f.then", "m.run"), w(&format!("f.{port}"), "m.session")]);
    let (problems, error) = check(&via("id"));
    assert_eq!(buffaflow_core::json::to_value(&problems), json!([{ "node": "m", "port": "session", "wire": "f.id->m.session", "severity": "error", "message": "f.id gives string, but m.session takes session" }]));
    assert_eq!(error, None);
    for port in ["session", "raw", "loose"] {
        assert_eq!(check(&via(port)), (vec![], None), "{port}");
    }
}

#[test]
fn a_value_set_into_a_state_field_of_another_type_is_refused_at_save_too() {
    let graph = g(vec![n("a", "t.typed", json!({ "to": "x" }))], vec![w("ev.then", "a.run"), w("a.text", "state.set count")]);
    let (problems, error) = check(&graph);
    assert_eq!(problems.iter().filter(|p| is_type_mismatch(p)).map(|p| p.message.as_str()).collect::<Vec<_>>(), ["a.text gives string, but state field count is number"]);
    assert_eq!(error, None);
}

#[test]
fn only_an_error_that_says_gives_but_takes_or_is_is_a_type_mismatch() {
    let p = |severity: &str, message: &str| GraphProblem { severity: severity.into(), message: message.into(), ..Default::default() };
    assert!(is_type_mismatch(&p("error", "a.text gives string, but b.n takes number")));
    assert!(is_type_mismatch(&p("error", "a.text gives string, but state field count is number")));
    assert!(!is_type_mismatch(&p("warning", "a.text gives string, but b.n takes number")));
    assert!(!is_type_mismatch(&p("error", "b has no input called go")));
    assert!(!is_type_mismatch(&p("error", "a gives , but b takes ")));
}

/// The cases of check.test.ts's "a choice port takes only a typed value it lists", with their words.
#[test]
fn a_choice_port_takes_only_a_typed_value_it_lists() {
    let at = |values: Value, more: Vec<Value>| g(vec![n("s", "c.src", json!({})), n("c", "c.call", values)], [vec![w("ev.then", "s.run"), w("s.then", "c.run")], more].concat());
    let said = |graph: &Value| check(graph).0.iter().filter(|p| p.severity == "error").map(|p| (p.port.clone().unwrap_or_default(), p.message.clone())).collect::<Vec<_>>();
    let one = |port: &str, message: &str| vec![(port.to_string(), message.to_string())];
    assert_eq!(said(&at(json!({ "integration": "Stripe/" }), vec![])), one("integration", r#"c.integration takes one of its choices, not "Stripe/""#));
    assert_eq!(said(&at(json!({ "integration": "Stripe" }), vec![])), one("integration", r#"c.integration takes one of its choices, not "Stripe""#));
    assert_eq!(said(&at(json!({ "integration": 5 }), vec![])), one("integration", "c.integration takes one of its choices, not 5"));
    for ok in [json!({ "integration": "stripe" }), json!({ "integration": "" }), json!({ "integration": null }), json!({}), json!({ "integration": "{{ which }}" }), json!({ "later": "anything" }), json!({ "session": "ses_old" })] {
        assert_eq!(said(&at(ok.clone(), vec![])), vec![], "{ok}");
    }
    // a wire fills it in at run time: a string fits a choice, a number doesn't
    assert_eq!(check(&at(json!({ "integration": "Stripe/" }), vec![w("s.id", "c.integration")])).0, vec![]);
    assert_eq!(said(&at(json!({}), vec![w("s.n", "c.integration")])), one("integration", "s.n gives number, but c.integration takes choice"));
    // a choice offered under another input's value: only while that input holds it, or the run fills that input in
    assert_eq!(check(&at(json!({ "integration": "stripe", "table": "charges" }), vec![])).0, vec![]);
    assert_eq!(said(&at(json!({ "integration": "github", "table": "charges" }), vec![])), one("table", r#"c.table takes one of its choices, not "charges""#));
    assert_eq!(said(&at(json!({ "table": "charges" }), vec![])), one("table", r#"c.table takes one of its choices, not "charges""#));
    assert_eq!(said(&at(json!({ "integration": "{{ which }}", "table": "charges" }), vec![])), vec![]);
    assert_eq!(check(&at(json!({ "table": "issues" }), vec![w("s.id", "c.integration")])).0, vec![]);
    // a save refuses it; a run already going, or a workflow saved before the choices changed, still runs
    let (problems, error) = check(&at(json!({ "integration": "Stripe/" }), vec![]));
    assert_eq!(problems.iter().filter(|p| is_not_a_choice(p)).map(|p| p.port.as_deref().unwrap_or("")).collect::<Vec<_>>(), ["integration"]);
    assert!(!problems.iter().any(is_type_mismatch));
    assert_eq!(error, None);
    assert!(types_fit(Some("string"), Some("choice")) && types_fit(Some("choice"), Some("string")) && types_fit(Some("choice"), Some("choice")));
    assert!(!types_fit(Some("number"), Some("choice")) && !types_fit(Some("choice"), Some("session")));
}

/// An action or a trigger goes on at then or failed, nothing else: a type that lists another way out (an approval's
/// yes, a lookup's missing) is refused at save, once per output, on the node. A run still takes its wires.
#[test]
fn an_action_or_trigger_has_only_then_and_failed() {
    let graph = |ty: &str, port: &str| g(vec![n("a", ty, json!({})), n("b", "c.src", json!({}))], vec![w("ev.then", "a.run"), w(&format!("a.{port}"), "b.run")]);
    let errors = |graph: &Value| check(graph).0.into_iter().filter(|p| p.severity == "error").map(|p| (p.node.unwrap_or_default(), p.port.unwrap_or_default(), p.message)).collect::<Vec<_>>();
    let said = |port: &str| ("a".to_string(), port.to_string(), format!("a: test.approval has an execution output {port}, but an action or trigger goes on only at then or failed"));
    // test.approval lists then, failed, timeout, yes and no
    assert_eq!(errors(&graph("test.approval", "yes")), vec![said("timeout"), said("yes"), said("no")]);
    let (problems, error) = check(&graph("test.approval", "yes"));
    assert!(problems.iter().filter(|p| p.severity == "error").all(is_extra_exec_out));
    assert_eq!(error, None, "a run still takes it");
    // then and failed are fine, on a type that lists them and on one that doesn't
    assert_eq!(errors(&graph("c.src", "then")), vec![]);
    assert_eq!(errors(&graph("c.src", "failed")), vec![]);
    // flow nodes keep their own: a For each's each and done, a Wait's timeout
    let wait = g(vec![n("p", "flow.wait", json!({ "duration": "1m" })), n("b", "c.src", json!({})), n("c", "c.src", json!({}))], vec![w("ev.then", "p.run"), w("p.then", "b.run"), w("p.timeout", "c.run")]);
    assert_eq!(errors(&wait), vec![]);
    assert!(!is_extra_exec_out(&GraphProblem { message: "b has no input called go".into(), severity: "error".into(), ..Default::default() }));
}

/// Every port of every flow node says what it is, in a line the editor can show under it.
#[test]
fn every_flow_port_is_described() {
    let missing: Vec<String> = buffaflow_core::flow_node_types()
        .iter()
        .flat_map(|t| t.inputs.iter().chain(&t.outputs).filter(|p| p.description.as_deref().is_none_or(|d| d.is_empty() || d.chars().count() > 80)).map(move |p| format!("{}.{}", t.name, p.name)))
        .collect();
    assert!(missing.is_empty(), "no description of 80 characters or fewer: {missing:?}");
}

#[test]
fn a_setting_takes_a_value_but_a_wire_into_it_is_refused() {
    let at = |values: Value, more: Vec<Value>| g(vec![n("s", "c.src", json!({})), n("col", "v.column", values), n("c", "t.typed", json!({}))], [vec![w("ev.then", "s.run"), w("s.then", "c.run"), w("col.column", "c.to")], more].concat());
    let errors = |graph: &Value| check(graph).0.into_iter().filter(|p| p.severity == "error").map(|p| (p.node.unwrap_or_default(), p.port.unwrap_or_default(), p.message)).collect::<Vec<_>>();
    // set, with its parent set or wired: fine
    assert_eq!(errors(&at(json!({ "column": "todo", "board": "b1" }), vec![])), vec![]);
    assert_eq!(errors(&at(json!({ "column": "todo" }), vec![w("s.id", "col.board")])), vec![]);
    // a graph saved before it was a setting, with a wire into it: the save says so, at that port; a run still compiles
    let old = at(json!({}), vec![w("s.id", "col.column")]);
    assert_eq!(errors(&old), vec![("col".into(), "column".into(), "col.column is a setting of the node, not a port: set its value instead of wiring s.id into it".into())]);
    assert_eq!(check(&old).1, None);
}
