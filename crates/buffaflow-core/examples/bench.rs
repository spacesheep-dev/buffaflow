//! bench/run.ts's scenarios on the Rust core and its memory store: `cargo run --release --example bench`.
//! One JSON line per metric: {"metric", "min", "median", "p95", "n", "note"}; times in ms. The graphs, the host and the
//! sample counts are bench/graphs.ts's, bench/doubles.ts's and bench/run.ts's.
use buffaflow_core::memory::MemoryBackend;
use buffaflow_core::*;
use serde_json::{json, Value};
use std::time::Instant;

/// bench/doubles.ts's host: every bench.step is answered at once with its input; bench.wait parks for a year.
struct BenchHost(Vec<NodeTypeInfo>);
fn host() -> BenchHost {
    let exec = |name: &str| json!({ "name": name, "execution": true });
    let types = [
        ("bench.start", "event", json!([]), json!([exec("then"), { "name": "items", "type": "list<number>" }])),
        ("bench.step", "action", json!([exec("run"), { "name": "n", "type": "number" }]), json!([exec("then"), exec("failed"), { "name": "n", "type": "number" }])),
        ("bench.wait", "action", json!([exec("run")]), json!([exec("then"), exec("failed"), exec("timeout")])),
    ];
    BenchHost(
        types.map(|(name, kind, inputs, outputs)| serde_json::from_value(json!({ "name": name, "kind": kind, "inputs": inputs, "outputs": outputs, "version": "1" })).expect("a node type")).into(),
    )
}
impl Host for BenchHost {
    fn node_type(&self, name: &str) -> Option<NodeTypeInfo> {
        self.0.iter().find(|t| t.name == name).cloned()
    }
    fn run_step(&self, req: &StepRequest, _run_seq: u64) -> Option<Value> {
        Some(match req.node["type"].as_str() {
            Some("bench.wait") => json!({ "wait": { "on": "answer", "match": { "name": "answer", "where": { "step": req.step } }, "timeout": "366d" } }),
            Some("bench.start") => json!({ "done": { "outputs": { "items": req.input.get("items").cloned().unwrap_or(json!([])) } } }),
            _ => json!({ "done": { "outputs": { "n": req.input.get("n").cloned().unwrap_or(json!(0)) } } }),
        })
    }
}

fn wire(from: &str, port: &str, to: &str, to_port: &str) -> Value {
    json!({ "from": { "node": from, "port": port }, "to": { "node": to, "port": to_port } })
}
fn linear(n: usize, wait: bool) -> Value {
    let mut nodes = vec![json!({ "id": "start", "type": "bench.start" })];
    let mut wires = vec![];
    for i in 1..=n {
        nodes.push(json!({ "id": format!("s{i}"), "type": "bench.step", "values": { "n": i } }));
        wires.push(wire(&if i == 1 { "start".into() } else { format!("s{}", i - 1) }, "then", &format!("s{i}"), "run"));
    }
    if wait {
        nodes.push(json!({ "id": "park", "type": "bench.wait" }));
        wires.push(wire(&format!("s{n}"), "then", "park", "run"));
    }
    json!({ "nodes": nodes, "wires": wires, "version": format!("linear-{n}{}", if wait { "-wait" } else { "" }) })
}
fn for_each(n: usize, concurrency: usize) -> Value {
    let values = if concurrency == 1 { json!({}) } else { json!({ "concurrency": concurrency }) };
    let nodes = json!([{ "id": "start", "type": "bench.start" }, { "id": "each", "type": "flow.for_each", "values": values }, { "id": "body", "type": "bench.step" }]);
    let wires = json!([wire("start", "then", "each", "run"), wire("start", "items", "each", "items"), wire("each", "each", "body", "run"), wire("each", "item", "body", "n")]);
    json!({ "nodes": nodes, "wires": wires, "version": format!("for_each-{n}-x{concurrency}") })
}

/// One whole run on a fresh store: the time start() took (the host answers at once, so the run ends inside it).
fn run(graph: &Value, input: Value, status: &str) -> (f64, MemoryBackend, String) {
    let backend = MemoryBackend::new(None);
    let mut engine = Engine::new(backend.deps(host()), Options::default());
    let req = serde_json::from_value(json!({ "scope": "bench", "workflow": "bench", "graph": graph, "input": input })).expect("a start request");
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
