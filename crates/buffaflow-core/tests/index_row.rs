//! A waiting run's row says its soonest deadline: the cases of packages/core/test/index-row.test.ts.
use buffaflow_core::json::{from_str, to_string, Value};
use buffaflow_core::state::{permissive, replay};
use buffaflow_core::{parse_js, Entry, RunIndexRow};

const GOLDEN: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../testdata/golden");

/// The row after a golden journal's entries up to `seq`, each changed by `edit`.
fn row(name: &str, seq: u64, edit: &dyn Fn(&mut Value)) -> RunIndexRow {
    let text = std::fs::read_to_string(format!("{GOLDEN}/{name}.jsonl")).unwrap();
    let entries: Vec<Entry> = text
        .lines()
        .skip(1)
        .map(|l| parse_js(l).unwrap())
        .filter(|v| v["seq"].as_f64().unwrap() as u64 <= seq)
        .map(|mut v| {
            edit(&mut v);
            from_str(&to_string(&v)).unwrap()
        })
        .collect();
    replay(entries.iter(), &permissive).unwrap().unwrap().index_row()
}
fn as_is(_: &mut Value) {}

#[test]
fn it_is_the_waiting_steps_deadline() {
    let r = row("approval_times_out", 5, &as_is);
    assert_eq!((r.status.as_str(), r.summary.as_deref(), r.deadline), ("waiting", Some("ask: waiting on answer"), Some(1767484800000.0)));
    let r = row("wait_time", 7, &as_is);
    assert_eq!((r.status.as_str(), r.deadline), ("waiting", Some(1767229200000.0)));
}

#[test]
fn it_is_the_soonest_of_the_steps_it_waits_on_whichever_the_summary_names() {
    let r = row("cancel_reaches_jobs", 11, &|e| {
        if e["type"] == "step_waiting" && e["step"] == "laptop" {
            e["deadline"] = 1767227400000.0.into();
        }
    });
    assert_eq!((r.status.as_str(), r.summary.as_deref(), r.deadline), ("waiting", Some("box: waiting on job"), Some(1767227400000.0)));
}

#[test]
fn it_is_unset_when_no_waiting_step_has_one() {
    let r = row("cancel_reaches_jobs", 11, &|e| {
        if e["type"] == "step_waiting" {
            e["deadline"] = Value::Null;
        }
    });
    assert_eq!((r.status.as_str(), r.deadline), ("waiting", None));
    assert!(!to_string(&r).contains("deadline"));
}

#[test]
fn it_is_unset_while_it_runs_and_once_it_has_ended() {
    assert_eq!(row("cancel_reaches_jobs", 9, &as_is).deadline, None); // box waits, laptop and quick still run
    assert_eq!(row("approval_times_out", 6, &as_is).deadline, None); // timed out: the step carries on
    assert_eq!(row("cancel_reaches_jobs", 14, &as_is).deadline, None);
}

#[test]
fn it_says_what_the_waiting_step_waits_on() {
    assert_eq!(row("approval_times_out", 5, &as_is).waiting_on.as_deref(), Some("answer"));
    assert_eq!(row("wait_time", 7, &as_is).waiting_on.as_deref(), Some("time"));
    assert_eq!(row("cancel_reaches_jobs", 11, &as_is).waiting_on.as_deref(), Some("job"));
}

#[test]
fn it_is_the_first_of_answer_event_job_time_whichever_the_summary_names() {
    let r = row("cancel_reaches_jobs", 11, &|e| {
        if e["type"] == "step_waiting" && e["step"] == "laptop" {
            e["wait"]["on"] = "answer".into();
        }
    });
    assert_eq!((r.status.as_str(), r.summary.as_deref(), r.waiting_on.as_deref()), ("waiting", Some("box: waiting on job"), Some("answer")));
    let r = row("cancel_reaches_jobs", 11, &|e| {
        if e["type"] == "step_waiting" && e["step"] == "box" {
            e["wait"]["on"] = "time".into();
        }
    });
    assert_eq!((r.summary.as_deref(), r.waiting_on.as_deref()), (Some("box: waiting on time"), Some("job")));
}

#[test]
fn what_it_waits_on_is_unset_while_it_runs_and_once_it_has_ended() {
    assert_eq!(row("cancel_reaches_jobs", 9, &as_is).waiting_on, None);
    assert_eq!(row("approval_times_out", 6, &as_is).waiting_on, None);
    assert_eq!(row("cancel_reaches_jobs", 14, &as_is).waiting_on, None);
    assert!(!to_string(&row("cancel_reaches_jobs", 14, &as_is)).contains("waitingOn"));
}
