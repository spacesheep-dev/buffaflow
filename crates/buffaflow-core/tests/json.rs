//! The core's own JSON (src/json.rs): what it reads, what it writes, and that both are JavaScript's.
use buffaflow_core::json::{self, Map, Value};
use buffaflow_core::json::json as json_of;

fn round(text: &str) -> String {
    json::to_string(&json::from_str::<Value>(text).unwrap())
}

#[test]
fn numbers_are_written_as_javascript_writes_them() {
    for (text, js) in [
        ("0", "0"),
        ("-0", "0"),
        ("1.0", "1"),
        ("1.5", "1.5"),
        ("-12", "-12"),
        ("1e3", "1000"),
        ("1E+2", "100"),
        ("123456789012345", "123456789012345"),
        ("9007199254740993", "9007199254740992"),
        ("1e21", "1e+21"),
        ("1e-7", "1e-7"),
        ("0.000001", "0.000001"),
        ("123456789012345680000", "123456789012345680000"),
        ("0.1", "0.1"),
        ("-2.5e-3", "-0.0025"),
    ] {
        assert_eq!(round(text), js, "{text}");
    }
    for bad in ["01", "1.", ".5", "+1", "1e", "-", "1e999", "0x10", "NaN", "Infinity"] {
        assert!(json::from_str::<Value>(bad).is_err(), "{bad} is not JSON");
    }
}

#[test]
fn texts_keep_every_character_and_escape_as_json_stringify() {
    let text = r#""a\"b\\c\/d\b\f\n\r\t\u0001\u001fé😀 é 😀""#;
    let v: Value = json::from_str(text).unwrap();
    assert_eq!(v.as_str().unwrap(), "a\"b\\c/d\u{8}\u{c}\n\r\t\u{1}\u{1f}é😀 é 😀");
    assert_eq!(json::to_string(&v), r#""a\"b\\c/d\b\f\n\r\t\u0001\u001fé😀 é 😀""#);
    for bad in [r#""\ud83d""#, r#""\ude00""#, r#""\x""#, "\"a\nb\"", r#""open"#, r#""\u12""#] {
        assert!(json::from_str::<Value>(bad).is_err(), "{bad} is not JSON");
    }
}

#[test]
fn an_object_keeps_its_keys_in_order_small_or_big() {
    for n in [0usize, 1, 12, 13, 40, 5000] {
        let text = format!("{{{}}}", (0..n).map(|i| format!("\"k{}\":{i}", n - i)).collect::<Vec<_>>().join(","));
        let mut v: Value = json::from_str(&text).unwrap();
        assert_eq!(json::to_string(&v), text);
        let o = v.as_object_mut().unwrap();
        assert_eq!(o.len(), n);
        for i in 0..n {
            assert_eq!(o.get(&format!("k{}", n - i)), Some(&json_of!(i)), "{n} keys, key {i}");
        }
        assert!(o.get("k0").is_none() && !o.contains_key("nope"));
        if n > 2 {
            // A key put again keeps its place; one removed leaves the rest in order (shift) or gives its place to the last.
            o.insert(format!("k{n}"), json_of!("first"));
            assert_eq!(o.keys().next().unwrap(), &format!("k{n}"));
            assert_eq!(o.shift_remove(&format!("k{}", n - 1)), Some(json_of!(1)));
            assert_eq!(o.keys().nth(1).unwrap(), &format!("k{}", n - 2));
            let last = o.keys().last().unwrap().clone();
            assert_eq!(o.remove(&format!("k{n}")), Some(json_of!("first")));
            assert_eq!(o.keys().next().unwrap(), &last);
            assert_eq!(o.len(), n - 2);
            for key in o.keys().cloned().collect::<Vec<_>>() {
                assert!(o.contains_key(&key));
            }
        }
    }
    // A key twice: the first one's place, the last one's value, as JSON.parse.
    assert_eq!(round(r#"{"a":1,"b":2,"a":3}"#), r#"{"a":3,"b":2}"#);
    // The same keys and values in another order are the same object.
    assert_eq!(json_of!({ "a": 1, "b": [1, 2] }), json_of!({ "b": [1, 2], "a": 1 }));
    assert_ne!(json_of!({ "a": 1 }), json_of!({ "a": 1, "b": null }));
}

#[test]
fn what_is_not_json_is_refused() {
    for bad in ["", " ", "{", "[", "[1,]", "{\"a\":1,}", "{a:1}", "{\"a\" 1}", "[1 2]", "tru", "nul", "1 2", "{\"a\":}", "'a'", "[1],"] {
        assert!(json::from_str::<Value>(bad).is_err(), "{bad:?} is not JSON");
    }
    assert_eq!(round(" [ 1 , { \"a\" : null } , true , false ] \n"), r#"[1,{"a":null},true,false]"#);
    let deep = |n: usize| "[".repeat(n) + &"]".repeat(n);
    assert!(json::from_str::<Value>(&deep(128)).is_ok());
    assert!(json::from_str::<Value>(&deep(129)).is_err());
}

#[test]
fn the_macro_writes_what_it_reads() {
    let (name, list, none, key) = ("x", vec![1u32, 2], None::<String>, String::from("made"));
    let mut inner = Map::new();
    inner.insert("deep".into(), json_of!([[], {}]));
    let v = json_of!({
        "name": name,
        "n": 1 + 2,
        "list": list,
        "none": none,
        "null": null,
        "nested": { "a": [1, "two", { "three": 3.5 }, null, true], "call": name.len() },
        key.clone(): inner,
        "last": [name, list.len()],
    });
    assert_eq!(json::to_string(&v), r#"{"name":"x","n":3,"list":[1,2],"none":null,"null":null,"nested":{"a":[1,"two",{"three":3.5},null,true],"call":1},"made":{"deep":[[],{}]},"last":["x",2]}"#);
    assert_eq!(v["nested"]["a"][2]["three"], 3.5);
    assert!(v["nope"]["deeper"][3].is_null());
    assert_eq!(json::to_string_pretty(&json_of!({ "a": [1, {}], "b": {} })), "{\n  \"a\": [\n    1,\n    {}\n  ],\n  \"b\": {}\n}");
}

/// What the serde readers refused and a hand-written one could let through (found by reading the same random texts
/// with both): a field of the wrong type where null has a meaning, and a whole number past its type's end.
#[test]
fn contract_readers_refuse_what_serde_refused() {
    use buffaflow_core::{BlobRef, StepView};
    let view = |deadline: &str| json::from_str::<StepView>(&format!(r#"{{"step":"a","node":"n","status":"waiting","attempts":1{deadline}}}"#));
    assert_eq!(view("").unwrap().deadline, None);
    assert_eq!(view(r#","deadline":null"#).unwrap().deadline, Some(None));
    assert_eq!(view(r#","deadline":12.5"#).unwrap().deadline, Some(Some(12.5)));
    assert_eq!(json::to_string(&view(r#","deadline":null"#).unwrap()), r#"{"step":"a","node":"n","status":"waiting","attempts":1,"deadline":null}"#);
    for wrong in ["false", "\"soon\"", "{}", "[1]"] {
        assert!(view(&format!(r#","deadline":{wrong}"#)).is_err(), "{wrong}");
    }
    let bytes = |n: &str| json::from_str::<BlobRef>(&format!(r#"{{"blob":"b","bytes":{n}}}"#)).map(|b| b.bytes);
    assert_eq!(bytes("4294967296.0").unwrap(), 4294967296);
    assert_eq!(bytes("-0.0").unwrap(), 0);
    assert_eq!(bytes("9007199254740992").unwrap(), 9007199254740992);
    for wrong in ["18446744073709551616", "1e300", "1.5", "-1", "\"1\"", "null"] {
        assert!(bytes(wrong).is_err(), "{wrong}");
    }
    assert!(json::from_str::<StepView>(r#"{"step":"a","node":"n","status":"s","attempts":4294967296}"#).is_err());
    assert_eq!(json::from_str::<StepView>(r#"{"step":"a","node":"n","status":"s","attempts":4294967295}"#).unwrap().attempts, u32::MAX);
}

#[test]
fn a_ports_declared_default_is_kept_label_and_value() {
    use buffaflow_core::contract::{PortDefault, PortSpec};
    let text = r#"{"name":"calendar","type":"string","setting":true,"default":{"label":"primary","value":"primary"}}"#;
    let p: PortSpec = json::from_str(text).unwrap();
    assert_eq!(p.default, Some(PortDefault { label: "primary".into(), value: Some(Value::from("primary")) }));
    assert_eq!(json::to_string(&p), text);
    // worked out at run time: a label and no value
    let to: PortSpec = json::from_str(r#"{"name":"to","default":{"label":"you"}}"#).unwrap();
    assert_eq!(to.default, Some(PortDefault { label: "you".into(), value: None }));
    assert_eq!(json::to_string(&to), r#"{"name":"to","default":{"label":"you"}}"#);
    // a port with none says nothing about it
    assert_eq!(json::to_string(&json::from_str::<PortSpec>(r#"{"name":"since"}"#).unwrap()), r#"{"name":"since"}"#);
}
