//! A limiter that answers after the call (another process, asked with an await: the Worker's): the engine works a
//! transaction out as if its slots were given and parks it; the caller gets them and says what it got. Whatever it
//! gets, the journal is the one an engine with the limiter at hand writes: every golden, byte for byte.
use buffaflow_core::memory::MemoryLimiter;
use buffaflow_core::testing::run_fixture_with;
use buffaflow_core::{parse_js, Engine, Error, Limiter, Result};
use std::cell::Cell;
use std::fs;
use std::rc::Rc;

const DATA: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../testdata");

fn load(path: String) -> buffaflow_core::json::Value {
    parse_js(&fs::read_to_string(path).unwrap()).unwrap()
}

/// The memory limiter, out of the engine's reach: it only hears of slots given back.
struct Later(Rc<MemoryLimiter>);
impl Limiter for Later {
    fn acquire(&self, _: &str, node_type: &str) -> std::result::Result<(), f64> {
        panic!("a limiter that asks is never called for {node_type}")
    }
    fn release(&self, scope: &str, node_type: &str) {
        self.0.release(scope, node_type)
    }
    fn asks(&self, _: &str, _: &str) -> bool {
        true
    }
}

/// What the Worker does around every call: while it parks, get the slots it took, one at a time until one is
/// refused, and say so.
fn carried(engine: &mut Engine, limiter: &MemoryLimiter, scope: &str, run: &str, parks: &Cell<(u32, u32)>, call: &mut dyn FnMut(&mut Engine) -> Result<()>) -> Result<()> {
    let mut res = call(engine);
    for _guard in 0..10_000 {
        if !matches!(res, Err(Error::Parked)) {
            return res;
        }
        let answers: Vec<(String, u32, Option<f64>)> = engine
            .asked(run)
            .into_iter()
            .map(|(ty, n)| {
                let (mut given, mut retry_at) = (0, None);
                while given < n && retry_at.is_none() {
                    match limiter.acquire(scope, &ty) {
                        Ok(()) => given += 1,
                        Err(at) => retry_at = Some(at),
                    }
                }
                (ty, given, retry_at)
            })
            .collect();
        assert!(!answers.is_empty(), "parked with nothing asked");
        let refused = answers.iter().any(|a| a.2.is_some());
        parks.set((parks.get().0 + 1, parks.get().1 + refused as u32));
        res = match engine.grant(run, &answers) {
            Ok(true) => Ok(()),
            Ok(false) => call(engine),
            Err(e) => Err(e),
        };
    }
    panic!("{run} never settled");
}

#[test]
fn every_golden_with_the_limiter_asked_after_the_call() {
    let mut names: Vec<String> = fs::read_dir(format!("{DATA}/golden")).unwrap().map(|f| f.unwrap().file_name().into_string().unwrap()).filter_map(|f| f.strip_suffix(".jsonl").map(String::from)).collect();
    names.sort();
    let (mut failed, mut parked, mut refused) = (Vec::new(), 0, 0);
    for name in &names {
        let golden = fs::read_to_string(format!("{DATA}/golden/{name}.jsonl")).unwrap();
        let mut file = load(format!("{DATA}/graphs/{name}.host.json"));
        // A fixture with no limits gets one that never refuses: every host step still parks its transaction.
        if file.get("limits").is_none() {
            file["limits"] = buffaflow_core::json::json!({ "*": { "concurrent": 1000000 } });
        }
        let parks = Cell::new((0, 0));
        let r = run_fixture_with(name, &load(format!("{DATA}/graphs/{name}.json")), &file, None, &|l| Box::new(Later(l)), &|engine, _, limiter, scope, run, call| {
            carried(engine, limiter.expect("limits"), scope, run, &parks, call)
        });
        parked += parks.get().0;
        refused += parks.get().1;
        match r {
            Ok(r) if r.journal == golden => {}
            Ok(r) => {
                let line = r.journal.lines().zip(golden.lines()).position(|(a, b)| a != b).unwrap_or(r.journal.lines().count().min(golden.lines().count()));
                failed.push(format!("{name}: line {}\n  asked: {}\n  gold:  {}", line + 1, r.journal.lines().nth(line).unwrap_or("(none)"), golden.lines().nth(line).unwrap_or("(none)")));
            }
            Err(e) => failed.push(format!("{name}: {e}")),
        }
    }
    println!("goldens with the limiter asked after the call: {}/{}; {parked} transactions parked, {refused} with a slot refused", names.len() - failed.len(), names.len());
    assert!(failed.is_empty(), "{}/{} differ:\n{}", failed.len(), names.len(), failed.join("\n"));
    assert!(parked > 100 && refused > 0, "{parked} parked, {refused} refused");
}

fn fixtures() -> Vec<(String, buffaflow_core::json::Value, buffaflow_core::json::Value)> {
    let mut names: Vec<String> = fs::read_dir(format!("{DATA}/golden")).unwrap().map(|f| f.unwrap().file_name().into_string().unwrap()).filter_map(|f| f.strip_suffix(".jsonl").map(String::from)).collect();
    names.sort();
    names.into_iter().map(|n| (n.clone(), load(format!("{DATA}/graphs/{n}.json")), load(format!("{DATA}/graphs/{n}.host.json")))).collect()
}
/// The node types a graph's host steps have, in the order they first appear.
fn types_of(graph: &buffaflow_core::json::Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for node in graph["nodes"].as_array().into_iter().flatten() {
        let ty = node["type"].as_str().unwrap_or("");
        if !ty.starts_with("flow.") && !out.iter().any(|t| t == ty) {
            out.push(ty.to_string());
        }
    }
    out
}
fn outcome(r: Result<buffaflow_core::testing::FixtureRun>) -> String {
    match r {
        Ok(r) => r.journal,
        Err(e) => format!("error: {e}"),
    }
}

/// Limits that refuse part way (two of five given, a rate that runs out, two limited types in one pass): the same
/// steps start in the same order, and the run wakes at the same times, as with the limiter at hand.
#[test]
fn a_limit_that_refuses_part_way_gives_the_same_journal() {
    use buffaflow_core::json::json;
    let (mut cases, mut parked, mut refused, mut failed) = (0, 0, 0, Vec::new());
    for (name, graph, file) in fixtures() {
        let types = types_of(&graph);
        let mut limits = vec![
            json!({ "*": { "concurrent": 1 } }),
            json!({ "*": { "concurrent": 2 } }),
            json!({ "*": { "perMinute": 2 } }),
            json!({ "*": { "perMinute": 3, "concurrent": 2 } }),
        ];
        if types.len() >= 2 {
            // Two limited types (and the rest free): each with its own count and time to try again.
            limits.push(json!({ types[0].clone(): { "concurrent": 1 }, types[1].clone(): { "perMinute": 1 } }));
            limits.push(json!({ types[0].clone(): { "perMinute": 2 }, types[1].clone(): { "concurrent": 2 } }));
        }
        for limit in limits {
            let mut file = file.clone();
            file["limits"] = limit.clone();
            let direct = outcome(run_fixture_with(&name, &graph, &file, None, &|l| Box::new(l), &|engine, _, _, _, _, call| call(engine)));
            let parks = Cell::new((0, 0));
            // Types with no limit aren't asked for, as the Worker knows which have one.
            let later = outcome(run_fixture_with(&name, &graph, &file, None, &|l| Box::new(Limited(l)), &|engine, _, limiter, scope, run, call| {
                carried(engine, limiter.expect("limits"), scope, run, &parks, call)
            }));
            cases += 1;
            parked += parks.get().0;
            refused += parks.get().1;
            if direct != later {
                let line = direct.lines().zip(later.lines()).position(|(a, b)| a != b).unwrap_or(direct.lines().count().min(later.lines().count()));
                failed.push(format!("{name} with {limit}: line {}\n  at hand: {}\n  asked:   {}", line + 1, direct.lines().nth(line).unwrap_or("(none)"), later.lines().nth(line).unwrap_or("(none)")));
            }
        }
    }
    println!("{cases} runs under a limit, asked after the call: {parked} transactions parked, {refused} with a slot refused");
    assert!(failed.is_empty(), "{} of {cases} differ:\n{}", failed.len(), failed.join("\n"));
    assert!(refused > 50, "{refused} refused");
}

/// As `Later`, for the types that have a limit only.
struct Limited(Rc<MemoryLimiter>);
impl Limiter for Limited {
    fn acquire(&self, scope: &str, node_type: &str) -> std::result::Result<(), f64> {
        assert!(!self.asks(scope, node_type), "a limiter that asks is never called for {node_type}");
        Ok(())
    }
    fn release(&self, scope: &str, node_type: &str) {
        self.0.release(scope, node_type)
    }
    fn asks(&self, _: &str, node_type: &str) -> bool {
        self.0.limits.get(node_type).or(self.0.limits.get("*")).is_some()
    }
}

/// The process dies while a call is parked: nothing of it was written. A new engine makes the call again and asks
/// again, and the journal is the one a restart before that call gives with the limiter at hand.
#[test]
fn an_engine_dropped_while_parked_asks_again() {
    use buffaflow_core::json::json;
    let (mut cases, mut dropped, mut failed) = (0, 0, Vec::new());
    for (name, graph, file) in fixtures() {
        for limit in [json!({ "*": { "concurrent": 1000000 } }), json!({ "*": { "concurrent": 1 } })] {
            let mut file = file.clone();
            file["limits"] = limit.clone();
            for at in 0..6 {
                let n = Cell::new(0);
                let direct = outcome(run_fixture_with(&name, &graph, &file, None, &|l| Box::new(l), &|engine, remake, _, _, _, call| {
                    n.set(n.get() + 1);
                    if n.get() - 1 == at {
                        *engine = remake();
                    }
                    call(engine)
                }));
                let (n, parks, did) = (Cell::new(0), Cell::new((0, 0)), Cell::new(false));
                let later = outcome(run_fixture_with(&name, &graph, &file, None, &|l| Box::new(Later(l)), &|engine, remake, limiter, scope, run, call| {
                    n.set(n.get() + 1);
                    if n.get() - 1 == at {
                        // The call, parked or not, is lost with its engine before anyone answers; then made again.
                        let first = call(engine);
                        did.set(matches!(first, Err(Error::Parked)));
                        *engine = remake();
                        if !did.get() {
                            return first;
                        }
                    }
                    carried(engine, limiter.expect("limits"), scope, run, &parks, call)
                }));
                if !did.get() {
                    continue; // that call didn't park: nothing to compare
                }
                cases += 1;
                dropped += 1;
                if direct != later {
                    let line = direct.lines().zip(later.lines()).position(|(a, b)| a != b).unwrap_or(direct.lines().count().min(later.lines().count()));
                    failed.push(format!("{name} with {limit}, call {at}: line {}\n  at hand: {}\n  asked:   {}", line + 1, direct.lines().nth(line).unwrap_or("(none)"), later.lines().nth(line).unwrap_or("(none)")));
                }
            }
        }
    }
    println!("{cases} runs with an engine dropped while parked ({dropped} parked calls lost)");
    assert!(failed.is_empty(), "{} of {cases} differ:\n{}", failed.len(), failed.join("\n"));
    assert!(cases > 30, "{cases} cases");
}
