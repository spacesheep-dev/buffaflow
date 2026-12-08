//! Group commit: an append commits once, with the index row before it inside its transaction. Two connections to
//! one runs file stand in for two processes; a connection leaked without being dropped stands in for a crash.
use buffaflow::sqlite::{open, Db, SqliteStore, P};
use buffaflow_core::state::{permissive, replay};
use buffaflow_core::{parse_js, testing::run_fixture_on, Entry, RunIndexRow, Store};
use std::rc::Rc;

const GRAPHS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../testdata/graphs");

/// A real run's journal: the for_each_collect fixture's.
fn journal() -> (String, Vec<Entry>) {
    let load = |file: &str| parse_js(&std::fs::read_to_string(format!("{GRAPHS}/{file}")).unwrap()).unwrap();
    let db = open(":memory:").unwrap();
    run_fixture_on("for_each_collect", &load("for_each_collect.json"), &load("for_each_collect.host.json"), Some(Rc::new(SqliteStore(db.clone())))).unwrap();
    let run = db.one("SELECT run FROM journal LIMIT 1", &[], |r| r.text(0).to_string()).unwrap().unwrap();
    let entries = SqliteStore(db).read(&run, 0, None).unwrap();
    (run, entries)
}

fn row_of(entries: &[Entry]) -> RunIndexRow {
    replay(entries.iter(), &permissive).unwrap().unwrap().index_row()
}
/// (the journal's last seq, the seq the index row stands for, the row's stale mark), as another process sees them.
fn seen(db: &Db, run: &str) -> (i64, i64, i64) {
    let end = db.one("SELECT coalesce(max(seq), 0) FROM journal WHERE run = ?", &[P::T(run)], |r| r.int(0)).unwrap().unwrap();
    let (seq, stale) = db.one("SELECT seq, stale FROM runs WHERE run = ?", &[P::T(run)], |r| (r.int(0), r.int(1))).unwrap().unwrap_or((0, 1));
    (end, seq, stale)
}

#[test]
fn the_index_lags_by_one_append_at_most_and_a_crash_is_mended() {
    let dir = std::env::temp_dir().join(format!("buffaflow-group-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("runs.sqlite");
    let path = path.to_str().unwrap();
    let (run, entries) = journal();
    assert!(entries.len() > 12);

    let store = SqliteStore(open(path).unwrap());
    let other = open(path).unwrap();
    let (mut lagged, mut crash_at) = (0, None);
    for k in 1..entries.len() {
        // As the engine does: the append, then the row of the run as it now stands.
        let before: i64 = other.one("PRAGMA data_version", &[], |r| r.int(0)).unwrap().unwrap();
        assert_eq!(store.append(&run, &entries[k - 1..k], k as u64 - 1).unwrap(), k as u64);
        let row = row_of(&entries[..k]);
        store.put_index(&row).unwrap();
        let commits = other.one("PRAGMA data_version", &[], |r| r.int(0)).unwrap().unwrap() - before;
        assert_eq!(store.get_index(&run).unwrap(), Some(row.clone()), "this connection reads its own row at once");

        let (end, seq, stale) = seen(&other, &run);
        assert_eq!(end, k as i64);
        assert!(seq == end || seq == end - 1, "after {k} entries the row stands for {seq}: one append behind at most, never ahead");
        assert_eq!(stale, (seq != end) as i64, "a row behind its journal is marked, so the next open rebuilds it");
        let theirs = SqliteStore(other.clone()).get_index(&run).unwrap().unwrap();
        if seq == end {
            assert_eq!(theirs, row);
        } else {
            // Only steps and updatedAt wait: what a list filters or shows is in the file already.
            assert_eq!((&theirs.status, theirs.ended_at, &theirs.summary), (&row.status, row.ended_at, &row.summary));
            assert_eq!(commits, 1, "an append whose row waits commits once");
            lagged += 1;
            crash_at.get_or_insert(k);
        }
    }
    assert!(lagged > 3, "{lagged} rows waited for the next append");

    // A list writes what waits; so does closing the connection.
    let k = entries.len();
    store.list_runs(&Default::default()).unwrap();
    assert_eq!(seen(&other, &run), (k as i64 - 1, k as i64 - 1, 0));
    drop(store);

    // A crash with a row still in memory: the journal is one append ahead of the row, and the next open mends it.
    let k = crash_at.unwrap();
    let path2 = dir.join("crash.sqlite");
    let path2 = path2.to_str().unwrap();
    let store = SqliteStore(open(path2).unwrap());
    for i in 1..=k {
        store.append(&run, &entries[i - 1..i], i as u64 - 1).unwrap();
        store.put_index(&row_of(&entries[..i])).unwrap();
    }
    std::mem::forget(store);
    let other = rusqlite_free_look(path2);
    assert_eq!((other.0, other.1), (k as i64, k as i64 - 1), "as the crash left it");
    let again = open(path2).unwrap();
    assert_eq!(seen(&again, &run), (k as i64, k as i64, 0));
    assert_eq!(SqliteStore(again).get_index(&run).unwrap(), Some(row_of(&entries[..k])));
    let _ = std::fs::remove_dir_all(&dir);
}

/// The file as it is, without the mending that `open` does.
fn rusqlite_free_look(path: &str) -> (i64, i64, i64) {
    let db = Rc::new(Db::open(path).unwrap());
    let run = db.one("SELECT run FROM journal LIMIT 1", &[], |r| r.text(0).to_string()).unwrap().unwrap();
    seen(&db, &run)
}
