//! bench/run.ts's scenarios on the Rust core and its memory store: `cargo run --release --example bench`.
//! One JSON line per metric: {"metric", "min", "median", "p95", "n", "note"}; times in ms. The graphs, the host and the
//! sample counts are bench/graphs.ts's, bench/doubles.ts's and bench/run.ts's.
use buffaflow_core::memory::MemoryBackend;
use buffaflow_core::testing::bench::{for_each, host, linear};
use buffaflow_core::*;
use buffaflow_core::json::{json, Value};
use std::time::Instant;

/// One whole run on a fresh store: the time start() took (the host answers at once, so the run ends inside it).
fn run(graph: &Value, input: Value, status: &str) -> (f64, MemoryBackend, String) {
    let backend = MemoryBackend::new(None);
    let mut engine = Engine::new(backend.deps(host()), Options::default());
    let req = buffaflow_core::json::from_value(json!({ "scope": "bench", "workflow": "bench", "graph": graph, "input": input })).expect("a start request");
    let t = Instant::now();
    let run = engine.start(req).expect("start").run;
    let ms = t.elapsed().as_secs_f64() * 1e3;
    assert_eq!(engine.get_run(&run).expect("the store").expect("the run").index.status, status);
    (ms, backend, run)
}
fn row(metric: &str, mut ms: Vec<f64>, note: String) {
    ms.sort_by(f64::total_cmp);
    let at = |q: f64| ms[((ms.len() as f64 * q).ceil() as usize).clamp(1, ms.len()) - 1];
    println!("{}", json!({ "metric": metric, "min": ms[0], "median": at(0.5), "p95": at(0.95), "n": ms.len(), "note": note }));
}

fn main() {
    // `bench <part of a metric's name> <times>`: only those scenarios, their samples taken `times` over (for a profiler).
    let only = std::env::args().nth(1).unwrap_or_default();
    let times: usize = std::env::args().nth(2).and_then(|n| n.parse().ok()).unwrap_or(1);
    let items = |n: usize| json!({ "items": (0..n).collect::<Vec<_>>() });
    for (label, graph, input, samples) in [
        ("linear 1,000", linear(1000, false), json!({}), 30),
        ("for_each 10,000", for_each(10_000, 1), items(10_000), 15),
        ("for_each 10,000, concurrency 100", for_each(10_000, 100), items(10_000), 15),
    ] {
        if !label.contains(&only) {
            continue;
        }
        let samples = samples * times;
        run(&graph, input.clone(), "done"); // a warm-up
        let (_, backend, id) = run(&graph, input.clone(), "done");
        let journal = Engine::new(backend.deps(host()), Options::default()).export_journal(&id).expect("the journal");
        let note = format!("{} entries, {} step_done, {} B exported", journal.lines().count() - 1, journal.matches("\"type\":\"step_done\"").count(), journal.len());
        row(&format!("{label}: run time"), (0..samples).map(|_| run(&graph, input.clone(), "done").0).collect(), note);
    }
    if !"resume".contains(&only) {
        return;
    }
    // resume: a run of 10,001 entries parked on a year's wait; a new engine over the same store wakes it (a replay).
    let (_, backend, id) = run(&linear(4998, true), json!({}), "waiting");
    let entries = backend.store.last_seq(&id).expect("the store");
    let ms = (0..30 * times + 1).map(|_| {
        let mut engine = Engine::new(backend.deps(host()), Options::default());
        let t = Instant::now();
        engine.wake(&id).expect("wake");
        t.elapsed().as_secs_f64() * 1e3
    });
    let ms: Vec<f64> = ms.skip(1).collect();
    assert_eq!(backend.store.last_seq(&id).expect("the store"), entries, "a wake of a parked run writes nothing");
    row(&format!("resume {entries}-entry run: new engine, wake"), ms, format!("{entries} entries"));
}
