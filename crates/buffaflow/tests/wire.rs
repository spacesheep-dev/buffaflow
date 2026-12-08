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
