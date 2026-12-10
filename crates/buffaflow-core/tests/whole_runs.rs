//! Whole runs whose journal alone doesn't show the fault: what the host was asked, and two engines on one store.
use buffaflow_core::memory::MemoryBackend;
use buffaflow_core::testing::{run_fixture, CannedHost};
use buffaflow_core::{parse_js, Engine, Options, StartRequest};
use std::fs;
use std::rc::Rc;

const DATA: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../testdata");

/// A run that fails in the transaction that started another step: that step's host call is never made.
#[test]
fn a_run_that_ended_makes_no_host_calls() {
    let name = "run_fails_before_calls";
    let load = |path: String| parse_js(&fs::read_to_string(path).unwrap()).unwrap();
    let r = run_fixture(name, &load(format!("{DATA}/graphs/{name}.json")), &load(format!("{DATA}/graphs/{name}.host.json"))).unwrap();
    assert!(r.journal.contains(r#""type":"step_started","step":"a""#) && r.journal.trim_end().ends_with(r#""status":"failed","reason":"each: items is not a list","code":"step_failed"}"#), "{}", r.journal);
    let called: Vec<String> = r.host.calls.borrow().iter().map(|c| c.step.clone()).collect();
    assert!(called.is_empty(), "the host was asked to run {called:?} after the run had failed");
}

/// Two engines (two processes) on one store. The one whose append loses reloads and goes again: the step it starts
/// then reads the values the journal has, not the ones it made for the append that wasn't written.
#[test]
fn the_loser_of_an_append_reads_what_the_journal_has() {
    let graph = parse_js(
        r#"{"nodes":[{"id":"ev","type":"test.event"},{"id":"a","type":"test.action"},{"id":"b","type":"test.action"},{"id":"c","type":"test.action"}],
            "wires":[{"from":{"node":"ev","port":"then"},"to":{"node":"a","port":"run"}},
                     {"from":{"node":"ev","port":"then"},"to":{"node":"b","port":"run"}},
                     {"from":{"node":"a","port":"then"},"to":{"node":"c","port":"run"}},
                     {"from":{"node":"b","port":"out"},"to":{"node":"c","port":"x"}}]}"#,
    )
    .unwrap();
    // Every step hangs: its answer comes by hand.
    let file = parse_js(r#"{"steps":{"test.action":{"hang":true}}}"#).unwrap();
    let backend = MemoryBackend::new(None);
    let make = || Engine::new(backend.deps(Rc::new(CannedHost::new(file.clone()))), Options::default());
    let (mut first, mut second) = (make(), make());
    let run = first.start(StartRequest { scope: "space_test".into(), graph, ..Default::default() }).unwrap().run;
    let started = |e: &Engine, step: &str| -> (u64, String) {
        let found = e.list_run_events(&run, 0, None).unwrap().into_iter().map(|x| (x.seq, x.line())).find(|x| x.1.contains(&format!(r#""type":"step_started","step":"{step}""#)));
        found.unwrap_or_else(|| panic!("{step} didn't start"))
    };
    let (a, b) = (started(&first, "a").0, started(&first, "b").0);
    let done = |letter: &str| parse_js(&format!(r#"{{"done":{{"outputs":{{"out":"{}"}}}}}}"#, letter.repeat(300))).unwrap();
    // The second engine journals b's answer. The first, one append behind, journals a's: a conflict, a reload, again.
    second.wake(&run).unwrap();
    second.answer(&run, "b", b, done("B")).unwrap();
    first.answer(&run, "a", a, done("A")).unwrap();
    let c = started(&first, "c").1;
    assert!(c.contains(&format!(r#""x":"{}""#, "B".repeat(300))), "c.x is b's output, 300 Bs; c started with {}", &c[..c.len().min(240)]);
    // And what it journaled is what a replay gives.
    assert_eq!(make().export_journal(&run).unwrap(), first.export_journal(&run).unwrap());
}
