//! The core's gate, on the SQLite store: every graph in testdata/graphs, run with its canned host and its journal
//! kept in SQLite (in memory, and in a file), gives its golden journal byte for byte.
use buffaflow::sqlite::{open, SqliteStore};
use buffaflow_core::{parse_js, testing::run_fixture_on, Store};
use std::fs;
use std::rc::Rc;

const DATA: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../testdata");

fn load(path: String) -> buffaflow_core::json::Value {
    parse_js(&fs::read_to_string(path).unwrap()).unwrap()
}

fn goldens(store: &dyn Fn(&str) -> Rc<dyn Store>) {
    let mut names: Vec<String> =
        fs::read_dir(format!("{DATA}/golden")).unwrap().map(|f| f.unwrap().file_name().into_string().unwrap()).filter_map(|f| f.strip_suffix(".jsonl").map(String::from)).collect();
    names.sort();
    let mut failed = Vec::new();
    for name in &names {
        let golden = fs::read_to_string(format!("{DATA}/golden/{name}.jsonl")).unwrap();
        match run_fixture_on(name, &load(format!("{DATA}/graphs/{name}.json")), &load(format!("{DATA}/graphs/{name}.host.json")), Some(store(name))) {
            Ok(r) if r.journal == golden => {}
            Ok(r) => {
                let line = r.journal.lines().zip(golden.lines()).position(|(a, b)| a != b).unwrap_or(r.journal.lines().count().min(golden.lines().count()));
                failed.push(format!("{name}: line {}\n  rust: {}\n  gold: {}", line + 1, r.journal.lines().nth(line).unwrap_or("(none)"), golden.lines().nth(line).unwrap_or("(none)")));
            }
            Err(e) => failed.push(format!("{name}: {e}")),
        }
    }
    println!("goldens passing on SQLite: {}/{}", names.len() - failed.len(), names.len());
    assert!(names.len() >= 37 && failed.is_empty(), "{}/{} goldens differ:\n{}", failed.len(), names.len(), failed.join("\n"));
}

#[test]
fn golden_journals_byte_for_byte_in_memory() {
    goldens(&|_| Rc::new(SqliteStore(open(":memory:").unwrap())));
}

#[test]
fn golden_journals_byte_for_byte_in_a_file() {
    let dir = std::env::temp_dir().join(format!("buffaflow-golden-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    // One file for all of them, as a runs file is: every fixture's run is run_…01, so each gets its own file here.
    goldens(&|name| Rc::new(SqliteStore(open(dir.join(format!("{name}.sqlite")).to_str().unwrap()).unwrap())));
    fs::remove_dir_all(&dir).unwrap();
}

/// The index and the list, against the memory store: the same rows in the same order, page by page.
#[test]
fn list_runs_pages_as_the_memory_store_does() {
    use buffaflow_core::memory::MemoryStore;
    use buffaflow_core::{ListRunsQuery, RunIndexRow};
    let (sql, mem) = (SqliteStore(open(":memory:").unwrap()), MemoryStore::default());
    for i in 0..23u32 {
        let status = ["running", "failed", "done", "waiting"][i as usize % 4];
        let row = RunIndexRow {
            run: format!("run_{i:02}"),
            scope: if i % 5 == 0 { "other" } else { "local" }.into(),
            workflow: format!("w{}", i % 3),
            graph_version: "1".into(),
            status: status.into(),
            started_at: 1_000.0 + (i / 2) as f64,
            updated_at: 2_000.0,
            ended_at: (status == "done").then_some(3_000.0),
            summary: (status == "failed").then(|| "it broke".to_string()),
            deadline: (status == "waiting").then_some(9_000.0 + i as f64),
            waiting_on: (status == "waiting").then(|| ["answer", "time"][i as usize % 2].to_string()),
            steps: i as u64,
        };
        sql.put_index(&row).unwrap();
        mem.put_index(&row).unwrap();
        assert_eq!(sql.get_index(&row.run).unwrap(), Some(row));
    }
    for q in [
        ListRunsQuery { limit: Some(4.0), ..Default::default() },
        ListRunsQuery { limit: Some(4.0), failed_first: true, ..Default::default() },
        ListRunsQuery { limit: Some(3.0), scope: Some("local".into()), status: Some(vec!["failed".into(), "done".into()]), ..Default::default() },
        ListRunsQuery { limit: Some(5.0), workflow: Some("w1".into()), before: Some(1_008.0), failed_first: true, ..Default::default() },
    ] {
        let all = |store: &dyn Store| {
            let (mut q, mut runs) = (q.clone(), Vec::new());
            loop {
                let page = store.list_runs(&q).unwrap();
                assert!(page.runs.len() <= q.limit.unwrap() as usize);
                runs.extend(page.runs);
                match page.cursor {
                    Some(c) => q.cursor = Some(c),
                    None => return runs,
                }
            }
        };
        let (a, b) = (all(&sql), all(&mem));
        assert!(!a.is_empty());
        assert_eq!(a, b);
    }
    assert_eq!(sql.claim_start_key("local", "k", "run_a").unwrap(), "run_a");
    assert_eq!(sql.claim_start_key("local", "k", "run_b").unwrap(), "run_a");
    let blob = sql.put_blob(b"").unwrap();
    assert_eq!(sql.get_blob(&blob).unwrap(), b"");
}
