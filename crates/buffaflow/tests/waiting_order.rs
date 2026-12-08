//! A list of waiting runs in the order a person works through them (ListRunsQuery.order "waiting"), on the SQLite
//! store and the memory store: the case of packages/conformance's "lists 300 waiting runs…".
use buffaflow::sqlite::{open, SqliteStore};
use buffaflow_core::memory::MemoryStore;
use buffaflow_core::{ListRunsQuery, RunIndexRow, Store};

const KINDS: [&str; 4] = ["answer", "event", "job", "time"];
const T0: f64 = 1_800_000_000_000.0;

fn row(run: String, status: &str) -> RunIndexRow {
    RunIndexRow { run, scope: "space_waiting".into(), workflow: "wf_a".into(), graph_version: "v1".into(), status: status.into(), started_at: T0, updated_at: T0, ended_at: None, summary: None, deadline: None, waiting_on: None, steps: 0 }
}

/// 300 waiting rows, the oldest-started a question with the soonest deadline, and the order they should list in.
fn rows() -> (Vec<RunIndexRow>, Vec<RunIndexRow>) {
    let mut rows: Vec<RunIndexRow> = (0..300usize)
        .map(|i| {
            let on = KINDS[if i % 7 == 0 { 0 } else { i % 4 }];
            let mut r = row(format!("run_{:03}", (i * 131) % 300), "waiting");
            (r.workflow, r.started_at, r.updated_at) = (if i % 2 == 1 { "wf_a" } else { "wf_b" }.into(), T0 + i as f64 * 1000.0, T0 + i as f64 * 1000.0 + (i % 5) as f64 * 7.0);
            (r.summary, r.waiting_on) = (Some(format!("s: waiting on {on}")), Some(on.into()));
            // a third have no deadline, and some share one, so ties are broken by the longest wait and then the id
            r.deadline = (i % 3 != 1).then(|| T0 + 86_400_000.0 * (1 + (i * 37) % 11) as f64);
            r
        })
        .collect();
    (rows[0].waiting_on, rows[0].summary, rows[0].deadline) = (Some("answer".into()), Some("s: waiting on answer".into()), Some(T0 + 60_000.0));
    let mut want = rows.clone();
    let kind = |r: &RunIndexRow| KINDS.iter().position(|k| Some(*k) == r.waiting_on.as_deref()).unwrap();
    want.sort_by(|x, y| {
        (kind(x).cmp(&kind(y))).then(x.deadline.unwrap_or(f64::INFINITY).total_cmp(&y.deadline.unwrap_or(f64::INFINITY))).then(x.updated_at.total_cmp(&y.updated_at)).then(x.run.cmp(&y.run))
    });
    (rows, want)
}

fn ids(rows: &[RunIndexRow]) -> Vec<&str> {
    rows.iter().map(|r| r.run.as_str()).collect()
}

fn check(store: &dyn Store) {
    let (rows, mut want) = rows();
    // one from before rows said what they wait on comes last; rows that aren't waiting, or of another scope, never show
    let mut quiet = row("run_quiet".into(), "waiting");
    (quiet.started_at, quiet.updated_at, quiet.deadline) = (T0 - 5000.0, T0 - 5000.0, Some(T0 + 1.0));
    let mut elsewhere = row("run_elsewhere".into(), "waiting");
    (elsewhere.scope, elsewhere.waiting_on, elsewhere.deadline) = ("space_other".into(), Some("answer".into()), Some(T0));
    let others = ["running", "done", "failed", "cancelled"].map(|s| row(format!("run_{s}"), s));
    for r in rows.iter().rev().chain([&quiet, &elsewhere]).chain(&others) {
        store.put_index(r).unwrap();
    }
    want.push(quiet);
    assert_eq!(want[0].run, rows[0].run);
    let scope = || Some("space_waiting".to_string());
    let waiting = |limit: f64| ListRunsQuery { scope: scope(), order: Some("waiting".into()), limit: Some(limit), ..Default::default() };

    // newest started first, 200 at most at a time, never reaches it: the reason for the order
    let newest = store.list_runs(&ListRunsQuery { scope: scope(), status: Some(vec!["waiting".into()]), limit: Some(200.0), ..Default::default() }).unwrap();
    assert!(!newest.runs.iter().any(|r| r.run == rows[0].run));

    let first = store.list_runs(&waiting(20.0)).unwrap();
    assert_eq!(ids(&first.runs), ids(&want[..20]));
    assert_eq!(first.runs[0], rows[0]);
    assert!(first.cursor.is_some());

    let (mut q, mut all, mut pages) = (waiting(70.0), Vec::new(), 0);
    loop {
        let page = store.list_runs(&q).unwrap();
        all.extend(page.runs);
        pages += 1;
        match page.cursor {
            Some(c) => q.cursor = Some(c),
            None => break,
        }
    }
    assert_eq!(pages, 5);
    assert_eq!(ids(&all), ids(&want));

    let some = store.list_runs(&ListRunsQuery { waiting_on: Some(vec!["event".into(), "time".into()]), workflow: Some("wf_a".into()), ..waiting(500.0) }).unwrap();
    let wanted: Vec<RunIndexRow> = want.iter().filter(|r| matches!(r.waiting_on.as_deref(), Some("event" | "time")) && r.workflow == "wf_a").cloned().collect();
    assert!(wanted.len() > 10 && some.cursor.is_none());
    assert_eq!(ids(&some.runs), ids(&wanted));

    // answered: it leaves the list, and the next one is first
    let mut answered = rows[0].clone();
    (answered.status, answered.updated_at, answered.summary, answered.deadline, answered.waiting_on) = ("running".into(), T0 + 900_000.0, None, None, None);
    store.put_index(&answered).unwrap();
    assert_eq!(store.get_index(&answered.run).unwrap(), Some(answered));
    assert_eq!(store.list_runs(&waiting(1.0)).unwrap().runs[0].run, want[1].run);
    // a timer that becomes a question moves up among the questions
    let mut timer = want.iter().rfind(|r| r.waiting_on.as_deref() == Some("time")).unwrap().clone();
    (timer.updated_at, timer.waiting_on, timer.deadline) = (timer.updated_at + 1.0, Some("answer".into()), Some(T0 + 1.0));
    store.put_index(&timer).unwrap();
    assert_eq!(store.list_runs(&waiting(1.0)).unwrap().runs[0].run, timer.run);

    assert!(store.list_runs(&ListRunsQuery { cursor: Some("nonsense".into()), ..waiting(5.0) }).is_err());
}

#[test]
fn the_sqlite_store_lists_300_waiting_runs_soonest_deadline_first() {
    check(&SqliteStore(open(":memory:").unwrap()));
}

#[test]
fn the_memory_store_lists_300_waiting_runs_soonest_deadline_first() {
    check(&MemoryStore::default());
}

#[test]
fn the_engine_refuses_a_waiting_order_with_what_it_replaces() {
    use buffaflow_core::listing::check_list_query;
    let waiting = || ListRunsQuery { order: Some("waiting".into()), ..Default::default() };
    assert!(check_list_query(&waiting()).is_ok());
    assert!(check_list_query(&ListRunsQuery { waiting_on: Some(vec!["job".into()]), ..waiting() }).is_ok());
    assert!(check_list_query(&ListRunsQuery { status: Some(vec!["waiting".into()]), ..waiting() }).is_err());
    assert!(check_list_query(&ListRunsQuery { before: Some(1.0), ..waiting() }).is_err());
    assert!(check_list_query(&ListRunsQuery { failed_first: true, ..waiting() }).is_err());
    assert!(check_list_query(&ListRunsQuery { waiting_on: Some(vec!["lunch".into()]), ..waiting() }).is_err());
    assert!(check_list_query(&ListRunsQuery { order: Some("newest".into()), ..Default::default() }).is_err());
    assert!(check_list_query(&ListRunsQuery { waiting_on: Some(vec!["job".into()]), ..Default::default() }).is_err());
}
