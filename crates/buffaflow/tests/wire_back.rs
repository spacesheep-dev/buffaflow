//! What a client of a host reads back is what the engine wrote: every golden journal's entries, and the run view and
//! index row each run ends with, go to the protos' JSON and back (as the desktop app reads a hosted run) unchanged.
use buffaflow::app::App;
use buffaflow::sqlite::{open, SqliteStore};
use buffaflow::wire;
use buffaflow_core::json::{from_value, to_value, Value};
use buffaflow_core::{parse_js, testing::run_fixture_on, to_json, ListRunsQuery, RunIndexRow};
use std::fs;
use std::rc::Rc;

const DATA: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../testdata");

fn load(path: String) -> Value {
    parse_js(&fs::read_to_string(path).unwrap()).unwrap()
}
/// Over the wire as text, as a client gets it.
fn sent(v: Value) -> Value {
    parse_js(&to_json(&v)).unwrap()
}

#[test]
fn every_golden_entry_and_run_view_reads_back_as_written() {
    let dir = std::env::temp_dir().join(format!("buffaflow-wire-back-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let mut names: Vec<String> =
        fs::read_dir(format!("{DATA}/golden")).unwrap().map(|f| f.unwrap().file_name().into_string().unwrap()).filter_map(|f| f.strip_suffix(".jsonl").map(String::from)).collect();
    names.sort();
    let mut entries = 0;
    for name in &names {
        // The entries, as the journal has them (its first line is the file's header).
        for line in fs::read_to_string(format!("{DATA}/golden/{name}.jsonl")).unwrap().lines().skip(1) {
            let e = parse_js(line).unwrap();
            let back = wire::entry_from(&sent(wire::entry_to(&e).unwrap())).unwrap();
            assert_eq!(to_json(&back), to_json(&e), "{name}: {line}");
            entries += 1;
        }
        // The run as GetRun and ListRuns answer it.
        let db = dir.join(format!("{name}.sqlite"));
        let file = db.to_str().unwrap();
        run_fixture_on(name, &load(format!("{DATA}/graphs/{name}.json")), &load(format!("{DATA}/graphs/{name}.host.json")), Some(Rc::new(SqliteStore(open(file).unwrap())))).unwrap();
        let mut app = App::open(file, None).unwrap();
        let row = app.engine.list_runs(&ListRunsQuery::default()).unwrap().runs.remove(0);
        let view = app.engine.get_run(&row.run).unwrap().unwrap();
        let back: RunIndexRow = from_value(wire::index_row_from(&sent(wire::index_row_to(&to_value(&row)).unwrap())).unwrap()).unwrap();
        assert_eq!(back, row, "{name}: the index row");
        let back = wire::run_view_from(&sent(wire::run_view_to(&to_value(&view)).unwrap())).unwrap();
        assert_eq!(to_json(&back), to_json(&to_value(&view)), "{name}: the run view");
        let back: buffaflow_core::RunView = from_value(back).unwrap();
        assert_eq!((back.index, back.steps), (view.index, view.steps), "{name}: the run view, read");
    }
    fs::remove_dir_all(&dir).unwrap();
    assert!(names.len() >= 37 && entries > 400, "{} goldens, {entries} entries", names.len());
}

/// No golden run is left waiting: a run waiting on an answer with no deadline, and one waiting on a time.
#[test]
fn a_waiting_run_reads_back_as_written() {
    let view = parse_js(
        r#"{"index":{"run":"run_1","scope":"s","workflow":"w","graphVersion":"","status":"waiting","startedAt":1,"updatedAt":2,"deadline":9,"waitingOn":"answer","steps":2},
        "graph":{"nodes":[{"id":"ask","type":"ask","values":{"choices":["yes","no"]}}],"wires":[],"version":""},"input":null,
        "steps":[{"step":"ask","node":"ask","status":"waiting","attempts":1,"startedAt":1,"firstSeq":2,"lastSeq":3,"waitingOn":{"on":"answer","match":{"name":"answer","where":{"step":"ask"}}},"deadline":null},
        {"step":"nap","node":"nap","status":"waiting","attempts":1,"startedAt":1,"firstSeq":4,"lastSeq":5,"waitingOn":{"on":"time","until":9},"deadline":9}],"lastSeq":5}"#,
    )
    .unwrap();
    let back = wire::run_view_from(&sent(wire::run_view_to(&view).unwrap())).unwrap();
    assert_eq!(to_json(&back), to_json(&view));
    let read: buffaflow_core::RunView = from_value(back).unwrap();
    assert_eq!((read.index.waiting_on.as_deref(), read.steps[0].deadline), (Some("answer"), Some(None)));
}
