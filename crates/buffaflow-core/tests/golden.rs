//! The gate: every graph in testdata/graphs, run with its canned host, gives its golden journal byte for byte.
use buffaflow_core::{parse_js, testing::run_fixture};
use std::fs;

const DATA: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../testdata");

fn names() -> Vec<String> {
    let mut names: Vec<String> =
        fs::read_dir(format!("{DATA}/golden")).unwrap().map(|f| f.unwrap().file_name().into_string().unwrap()).filter_map(|f| f.strip_suffix(".jsonl").map(String::from)).collect();
    names.sort();
    names
}
fn load(path: String) -> buffaflow_core::json::Value {
    parse_js(&fs::read_to_string(path).unwrap()).unwrap()
}

#[test]
fn golden_journals_byte_for_byte() {
    let names = names();
    let mut failed = Vec::new();
    for name in &names {
        let golden = fs::read_to_string(format!("{DATA}/golden/{name}.jsonl")).unwrap();
        match run_fixture(name, &load(format!("{DATA}/graphs/{name}.json")), &load(format!("{DATA}/graphs/{name}.host.json"))) {
            Ok(r) if r.journal == golden => {}
            Ok(r) => {
                let line = r.journal.lines().zip(golden.lines()).position(|(a, b)| a != b).unwrap_or(r.journal.lines().count().min(golden.lines().count()));
                failed.push(format!("{name}: line {}\n  rust: {}\n  gold: {}", line + 1, r.journal.lines().nth(line).unwrap_or("(none)"), golden.lines().nth(line).unwrap_or("(none)")));
            }
            Err(e) => failed.push(format!("{name}: {e}")),
        }
    }
    println!("goldens passing: {}/{}", names.len() - failed.len(), names.len());
    assert!(names.len() >= 37 && failed.is_empty(), "{}/{} goldens differ:\n{}", failed.len(), names.len(), failed.join("\n"));
}
