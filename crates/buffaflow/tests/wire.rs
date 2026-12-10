//! The contract's JSON through the protos' JSON and back: cases of packages/core/test/wire.test.ts, with their words.
use buffaflow::wire::{node_type_from, node_type_to};
use buffaflow_core::NodeTypeInfo;
use buffaflow_core::json::{json, Value};

/// Numbers by value (a time read back is a float, the literal an integer).
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same(x, y)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same(v, w))),
        _ => a == b,
    }
}

#[test]
fn a_record_ports_fields_under_a_picked_value_go_through_as_they_came_and_are_left_out_when_unset() {
    let fields_for = json!([{ "for": { "port": "collection", "value": "spaces/sp_1/collections/tasks" }, "fields": [{ "name": "assignees", "type": "list" }, { "name": "title", "type": "string" }] }]);
    let t = json!({ "name": "s.changed", "kind": "event", "inputs": [{ "name": "collection", "type": "collection" }], "outputs": [{ "name": "then", "execution": true }, { "name": "record", "type": "record", "fieldsFor": fields_for }] });
    let proto = node_type_to(&t).unwrap();
    assert_eq!(proto["outputs"][1]["fieldsFor"], fields_for);
    assert!(proto["inputs"][0].get("fieldsFor").is_none());
    assert!(same(&node_type_from(&proto).unwrap(), &t));
    // the proto's own snake_case name reads too
    let mut snake = proto.clone();
    let port = snake["outputs"][1].as_object_mut().unwrap();
    let v = port.remove("fieldsFor").unwrap();
    port.insert("fields_for".into(), v);
    assert!(same(&node_type_from(&snake).unwrap(), &t));

    // The contract's own JSON, through the typed NodeTypeInfo.
    let info: NodeTypeInfo = buffaflow_core::json::from_value(t.clone()).unwrap();
    let f = &info.outputs[1].fields_for.as_ref().unwrap()[0];
    assert_eq!((f.for_.port.as_str(), f.fields.iter().map(|p| p.name.as_str()).collect::<Vec<_>>()), ("collection", vec!["assignees", "title"]));
    assert!(info.inputs[0].fields_for.is_none());
    assert!(same(&buffaflow_core::json::to_value(&info), &t));
}

#[test]
fn a_ports_picker_choices_label_detail_and_when_each_optional_part_left_out_when_unset() {
    let choices = json!([{ "value": "ses_1", "label": "buffaflow", "detail": "on mac-m4", "at": 1767225600123u64 }, { "value": "ses_2", "label": "loupe" }, { "value": "tasks", "label": "Tasks", "for": { "port": "space", "value": "sp_1" } }]);
    let t = json!({ "name": "s.message", "kind": "action", "inputs": [{ "name": "run", "execution": true }, { "name": "session", "type": "session", "choices": choices }], "outputs": [{ "name": "then", "execution": true }] });
    let proto = node_type_to(&t).unwrap();
    assert_eq!(proto["inputs"][1]["choices"], json!([{ "value": "ses_1", "label": "buffaflow", "detail": "on mac-m4", "at": "2026-01-01T00:00:00.123Z" }, { "value": "ses_2", "label": "loupe" }, { "value": "tasks", "label": "Tasks", "for": { "port": "space", "value": "sp_1" } }]));
    let back = node_type_from(&proto).unwrap();
    assert!(same(&back, &t), "{back} is not {t}");

    // No choices: the field is left out, both ways.
    let mut none = t.clone();
    none["inputs"] = json!([{ "name": "session", "type": "session", "choices": [] }]);
    let proto = node_type_to(&none).unwrap();
    assert_eq!(proto["inputs"][0], json!({ "name": "session", "type": "session" }));
    assert_eq!(node_type_from(&proto).unwrap()["inputs"][0], json!({ "name": "session", "type": "session" }));

    // The contract's own JSON, through the typed NodeTypeInfo.
    let info: NodeTypeInfo = buffaflow_core::json::from_value(t.clone()).unwrap();
    let c = info.inputs[1].choices.as_ref().unwrap();
    assert_eq!((c[0].detail.as_deref(), c[0].at, c[1].detail.as_deref(), c[1].at), (Some("on mac-m4"), Some(1767225600123.0), None, None));
    assert_eq!((c[0].for_.as_ref(), c[2].for_.as_ref().map(|f| (f.port.as_str(), f.value.as_str()))), (None, Some(("space", "sp_1"))));
    assert!(same(&buffaflow_core::json::to_value(&info), &t));
}

#[test]
fn a_runs_query_asks_for_the_waiting_order_and_a_row_says_what_it_waits_on() {
    use buffaflow::wire::{index_row_to, list_runs_from};
    let q = list_runs_from(&json!({ "scope": "s", "order": "RUN_ORDER_WAITING", "waitingOn": ["GRAPH_WAIT_ON_ANSWER", 4], "limit": 20 })).unwrap();
    assert!(same(&q, &json!({ "scope": "s", "order": "waiting", "waitingOn": ["answer", "time"], "limit": 20 })));
    // as numbers, and unspecified: newest started first, with nothing said
    assert!(same(&list_runs_from(&json!({ "order": 1 })).unwrap(), &json!({ "order": "waiting" })));
    assert!(same(&list_runs_from(&json!({ "order": "RUN_ORDER_UNSPECIFIED" })).unwrap(), &json!({})));
    assert!(list_runs_from(&json!({ "order": "RUN_ORDER_NEWEST" })).is_err());
    assert!(list_runs_from(&json!({ "waitingOn": ["GRAPH_WAIT_ON_LUNCH"] })).is_err());
    // started_before, and its old name: the new one first
    let before = |m: Value| list_runs_from(&m).unwrap();
    assert!(same(&before(json!({ "startedBefore": "1970-01-01T00:00:02Z" })), &json!({ "before": 2000 })));
    assert!(same(&before(json!({ "started_before": "1970-01-01T00:00:02Z" })), &json!({ "before": 2000 })));
    assert!(same(&before(json!({ "before": "1970-01-01T00:00:03Z" })), &json!({ "before": 3000 })));
    assert!(same(&before(json!({ "startedBefore": "1970-01-01T00:00:02Z", "before": "1970-01-01T00:00:03Z" })), &json!({ "before": 2000 })));

    let row = json!({ "run": "r", "scope": "s", "workflow": "w", "graphVersion": "1", "status": "waiting", "startedAt": 1000, "updatedAt": 2000, "summary": "a: waiting on job", "waitingOn": "job", "steps": 1 });
    assert_eq!(index_row_to(&row).unwrap()["waitingOn"], "GRAPH_WAIT_ON_JOB");
    let mut running = row.clone();
    running.as_object_mut().unwrap().remove("waitingOn");
    assert!(index_row_to(&running).unwrap().get("waitingOn").is_none());
}
