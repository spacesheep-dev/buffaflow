//! node_types_from on a small service (tests/protos/demo/v1/tickets.proto): its types, as demo.golden.json has them.
//! demo.json is buf's descriptor set for it, made from the repo's root with
//!   npx buf build --config '{"version":"v2","modules":[{"path":"proto"},{"path":"crates/buffaflow-core/tests/protos"}]}' \
//!     --path crates/buffaflow-core/tests/protos/demo --exclude-imports -o crates/buffaflow-core/tests/protos/demo.json
//! When what it makes changes on purpose: BLESS=1 cargo test --test protos, then read the golden's diff.
use buffaflow_core::json::{from_str, to_string_pretty, Value};
use buffaflow_core::node_types_from;
use buffaflow_core::json::json;
use buffaflow_core::protos::{first_sentence, ref_ports};
use buffaflow_core::Resource;

const DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/protos");

#[test]
fn node_types_from_the_demo_service() {
    let set: Value = from_str(&std::fs::read_to_string(format!("{DIR}/demo.json")).unwrap()).unwrap();
    let got = to_string_pretty(&node_types_from(&set)) + "\n";
    let golden = format!("{DIR}/demo.golden.json");
    if std::env::var_os("BLESS").is_some() {
        std::fs::write(&golden, &got).unwrap();
    }
    assert_eq!(got, std::fs::read_to_string(&golden).unwrap(), "BLESS=1 to write it again");
}

#[test]
fn a_comment_is_its_first_sentence_cut_to_80() {
    assert_eq!(first_sentence(" Only these. Unspecified: all.\n").as_deref(), Some("Only these"));
    assert_eq!(first_sentence(" Their address, e.g. \"ana@example.com\".\n").as_deref(), Some("Their address, e.g. \"ana@example.com\""));
    let long = first_sentence(&"word ".repeat(30)).unwrap();
    assert!(long.ends_with("word…") && long.chars().count() <= 80, "{long}");
    assert_eq!(first_sentence(" \n"), None);
}

fn column() -> Resource {
    Resource { ty: "demo.dev/Column".into(), pattern: "boards/{board}/columns/{column}".into() }
}

#[test]
fn a_value_node_makes_its_full_name_from_ids_or_names() {
    let name = |input: Value| column().name_from(&input);
    assert_eq!(name(json!({ "board": "b1", "column": "todo" })), Ok("boards/b1/columns/todo".into()));
    // a parent's full name, and the resource's own full name, which wins
    assert_eq!(name(json!({ "board": "boards/b1", "column": "todo" })), Ok("boards/b1/columns/todo".into()));
    assert_eq!(name(json!({ "board": "b2", "column": "boards/b1/columns/todo" })), Ok("boards/b1/columns/todo".into()));
    assert_eq!(name(json!({ "column": "todo" })), Err("a column needs its board".into()));
    assert_eq!(name(json!({ "board": "b1" })), Err("no column given".into()));
    assert_eq!(name(json!({ "board": "b1", "column": "cards/x" })), Err("cards/x isn't a column name (boards/{board}/columns/{column})".into()));
    assert_eq!(column().parse("boards/b1/columns/todo"), Some(vec![("board", "b1"), ("column", "todo")]));
    assert_eq!(column().parse("boards/b1/rows/todo"), None);
}

#[test]
fn a_ref_message_carries_a_full_name() {
    let set: Value = from_str(&std::fs::read_to_string(format!("{DIR}/demo.json")).unwrap()).unwrap();
    let refs = ref_ports(&set);
    let (ins, outs) = &refs["demo.v1.BoardService.MoveCard"];
    let shape = |list: &[(String, buffaflow_core::protos::RefShape)], port: &str| list.iter().find(|s| s.0 == port).unwrap().1.clone();
    let (board, was) = (shape(ins, "board"), shape(ins, "was"));
    assert_eq!(board.to_message("boards/b1"), Some(json!({ "id": "b1" })));
    assert_eq!(board.to_message("b1"), Some(json!({ "id": "b1" })));
    assert_eq!(board.to_message("labels/l1"), None);
    assert_eq!(was.to_message("boards/b1/columns/todo"), Some(json!({ "id": "todo", "board": { "id": "b1" } })));
    assert_eq!(was.to_name(&json!({ "id": "todo", "board": { "id": "b1" } })).as_deref(), Some("boards/b1/columns/todo"));
    assert_eq!(was.to_name(&json!({ "id": "todo" })), None);
    assert_eq!(shape(outs, "board").to_name(&json!({ "id": "b9" })).as_deref(), Some("boards/b9"));
    assert!(!refs.contains_key("demo.v1.TicketService.OpenTicket"));
}
