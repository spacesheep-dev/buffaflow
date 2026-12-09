//! node_types_from on a small service (tests/protos/demo/v1/tickets.proto): its types, as demo.golden.json has them.
//! demo.json is buf's descriptor set for it, made from the repo's root with
//!   npx buf build --config '{"version":"v2","modules":[{"path":"proto"},{"path":"crates/buffaflow-core/tests/protos"}]}' \
//!     --path crates/buffaflow-core/tests/protos/demo --exclude-imports -o crates/buffaflow-core/tests/protos/demo.json
//! When what it makes changes on purpose: BLESS=1 cargo test --test protos, then read the golden's diff.
use buffaflow_core::json::{from_str, to_string_pretty, Value};
use buffaflow_core::node_types_from;
use buffaflow_core::protos::first_sentence;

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
