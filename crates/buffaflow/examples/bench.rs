//! The core's bench (crates/buffaflow-core/examples/bench.rs) with the journal in a SQLite file, as bench/run.ts
//! --only sqlite has it: `cargo run --release -p buffaflow --example bench`. Each run gets a fresh file in a temp
//! folder (opened outside the timer); the timer, clock and ids are the memory backend's.
//! One JSON line per metric: {"metric", "min", "median", "p95", "n", "note"}; times in ms.
use buffaflow::sqlite::{open, SqliteStore};
use buffaflow_core::memory::MemoryBackend;
use buffaflow_core::testing::bench::{for_each, host, linear};
use buffaflow_core::*;
use buffaflow_core::json::{json, Value};
use std::rc::Rc;
use std::time::Instant;

struct Files(std::path::PathBuf, std::cell::Cell<usize>);
impl Files {
    fn next(&self) -> String {
        self.1.set(self.1.get() + 1);
        self.0.join(format!("{}.sqlite", self.1.get())).to_str().expect("a path").to_string()
    }
}
fn store(file: &str) -> Option<Rc<dyn Store>> {
    Some(Rc::new(SqliteStore(open(file).expect("sqlite"))) as Rc<dyn Store>)
}

/// One whole run on a fresh file: the time start() took (the host answers at once, so the run ends inside it).
fn run(files: &Files, graph: &Value, input: Value, status: &str) -> (f64, MemoryBackend, String, String) {
    let file = files.next();
    let backend = MemoryBackend::new(None);
    let mut engine = Engine::new(backend.deps_on(host(), store(&file)), Options::default());
    let req = buffaflow_core::json::from_value(json!({ "scope": "bench", "workflow": "bench", "graph": graph, "input": input })).expect("a start request");
    let t = Instant::now();
    let run = engine.start(req).expect("start").run;
    let ms = t.elapsed().as_secs_f64() * 1e3;
    assert_eq!(engine.get_run(&run).expect("the store").expect("the run").index.status, status);
    (ms, backend, run, file)
}
fn row(metric: &str, mut ms: Vec<f64>, note: String) {
    ms.sort_by(f64::total_cmp);
    let at = |q: f64| ms[((ms.len() as f64 * q).ceil() as usize).clamp(1, ms.len()) - 1];
    println!("{}", json!({ "metric": metric, "min": ms[0], "median": at(0.5), "p95": at(0.95), "n": ms.len(), "note": note }));
}

fn main() {
    let only = std::env::args().nth(1).unwrap_or_default();
    let dir = std::env::temp_dir().join(format!("buffaflow-bench-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("a temp folder");
    let files = Files(dir.clone(), Default::default());
    let items = |n: usize| json!({ "items": (0..n).collect::<Vec<_>>() });
    for (label, graph, input, samples) in [
        ("linear 1,000", linear(1000, false), json!({}), 30),
        ("for_each 10,000", for_each(10_000, 1), items(10_000), 15),
        ("for_each 10,000, concurrency 100", for_each(10_000, 100), items(10_000), 15),
    ] {
        if !label.contains(&only) {
            continue;
        }
        run(&files, &graph, input.clone(), "done"); // a warm-up
        row(&format!("{label}: run time"), (0..samples).map(|_| run(&files, &graph, input.clone(), "done").0).collect(), String::new());
    }
    if "resume".contains(&only) {
        // resume: a run of 10,001 entries parked on a year's wait; a new engine wakes it (a replay): over the open
        // file, then with the file opened again each time.
        let (_, backend, id, file) = run(&files, &linear(4998, true), json!({}), "waiting");
        let kept = store(&file);
        let entries = kept.as_ref().unwrap().last_seq(&id).expect("the store");
        let wake = |reopen: bool| -> Vec<f64> {
            let ms = (0..31).map(|_| {
                let t = Instant::now();
                let s = if reopen { store(&file) } else { kept.clone() };
                let mut engine = Engine::new(backend.deps_on(host(), s), Options::default());
                let t = if reopen { t } else { Instant::now() };
                engine.wake(&id).expect("wake");
                t.elapsed().as_secs_f64() * 1e3
            });
            ms.skip(1).collect()
        };
        row(&format!("resume {entries}-entry run: new engine, wake"), wake(false), format!("{entries} entries"));
        row(&format!("resume {entries}-entry run: reopen file, new engine, wake"), wake(true), format!("{entries} entries"));
        assert_eq!(kept.unwrap().last_seq(&id).expect("the store"), entries, "a wake of a parked run writes nothing");
    }
    let _ = std::fs::remove_dir_all(&dir);
}
