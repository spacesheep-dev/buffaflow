//! Where runs come from, on a thread of its own: the engine in this process (`buffaflow::app::App` holds `Rc`s, so it
//! never crosses threads), or a host over HTTPS (remote.rs), whose calls block. The window sends it requests and gets
//! each answer on a channel. It opens the source itself, so the window is up first: the phase says how far it got.
use crate::remote::{Hosted, Scope};
use buffaflow::app::App;
use buffaflow_core::json::Value;
use buffaflow_core::{parse_js, ListRunsQuery, RunIndexRow, RunView, Signal};
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};

/// What to open.
pub enum Open {
    /// A project's runs file, run by the engine in this process; `host` runs its steps (BUFFAFLOW_HOST).
    Local { db: PathBuf, host: Option<String> },
    /// A host at a URL (docs/hosts.md): signed in when it asks, the scope to open (`me`: the caller's own).
    Remote(Hosted),
    /// Nothing to open: why (a folder with no runs.sqlite).
    Fail(String),
}

/// How far the engine thread has got, for the window.
#[derive(Clone, Debug, PartialEq)]
pub enum Phase {
    /// No host picked yet: the window offers to add one.
    NoHost,
    /// Finding the host (its name as typed), or opening the runs file.
    Finding(String),
    /// The host signs people in, and there's no key: the sheet.
    SignIn(Sheet),
    Ready(Ready),
    /// Can't open it: why.
    Failed(String),
}

/// The sign-in sheet: the digits to check in the browser, and the page to confirm them on.
#[derive(Clone, Debug, PartialEq)]
pub struct Sheet {
    pub host: String,
    pub digits: String,
    pub url: String,
    /// The code ended (expired, turned down) or couldn't start: why. "Get a new code" starts again.
    pub ended: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Ready {
    /// Where the runs are, for the status bar: the folder, or "Spacesheep · James".
    pub place: String,
    /// The owners whose flows the caller may open (WhoAmI): none for a runs file.
    pub scopes: Vec<Scope>,
    pub scope: String,
    /// Retry and reset: an owner's, not a member's.
    pub can_change: bool,
    /// The host's own name ("Spacesheep", "This Mac"), and how it was reached, for the hosts list.
    pub name: String,
    pub via: Option<crate::hosts::Via>,
}

pub type Shared = Arc<Mutex<Phase>>;

pub fn set(phase: &Shared, p: Phase) {
    *phase.lock().unwrap() = p;
}

pub enum Ask {
    ListRuns,
    /// The run, unless its journal still ends at `seen`.
    Load {
        run: String,
        seen: u64,
    },
    Retry {
        run: String,
        step: String,
    },
    Reset {
        run: String,
        node: String,
    },
    /// Answer a step that waits on one: the signal `answer`, its payload as the step asked (model::Choice).
    Answer {
        run: String,
        id: String,
        payload: Value,
    },
    /// Open another owner's flows on the host (a scope from WhoAmI).
    Scope(String),
    /// The sign-in code ended: start a new one.
    SignIn,
}

pub enum Answer {
    Runs(Vec<RunIndexRow>),
    Run(Box<(RunView, Vec<Value>)>),
    Unchanged,
    Done,
    Failed(String),
}

#[derive(Clone)]
pub struct Engine {
    tx: Sender<(Ask, Sender<Answer>)>,
    phase: Shared,
}

impl Engine {
    /// Open the runs file, or find the host (signing in when it asks), on the engine thread: this returns at once,
    /// and the phase says how far it got.
    pub fn start(open: Open) -> Engine {
        let (tx, rx) = channel::<(Ask, Sender<Answer>)>();
        let phase: Shared = Arc::new(Mutex::new(Phase::Finding(match &open {
            Open::Local { db, .. } => place(db),
            Open::Remote(h) => crate::remote::host_name(&h.url),
            Open::Fail(_) => String::new(),
        })));
        let shared = phase.clone();
        let started = std::thread::Builder::new().name("buffaflow-engine".into()).spawn(move || match open {
            Open::Local { db, host } => {
                let mut app = match App::open(&db.to_string_lossy(), host) {
                    Ok(app) => app,
                    Err(e) => return set(&shared, Phase::Failed(e.to_string())),
                };
                set(&shared, Phase::Ready(Ready { place: place(&db), can_change: true, via: Some(crate::hosts::Via::Folder), ..Default::default() }));
                for (ask, reply) in rx {
                    let _ = reply.send(answer(&mut app, ask).unwrap_or_else(Answer::Failed));
                }
            }
            Open::Remote(h) => crate::remote::run(h, rx, shared),
            Open::Fail(why) => set(&shared, Phase::Failed(why)),
        });
        if let Err(e) = started {
            set(&phase, Phase::Failed(e.to_string()));
        }
        Engine { tx, phase }
    }

    pub fn phase(&self) -> Phase {
        self.phase.lock().unwrap().clone()
    }

    /// The phase once `done` says so, or the last one after `wait` (tests).
    #[cfg(test)]
    pub fn until(&self, wait: std::time::Duration, done: impl Fn(&Phase) -> bool) -> Phase {
        let by = std::time::Instant::now() + wait;
        loop {
            let p = self.phase();
            if done(&p) || std::time::Instant::now() > by {
                return p;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }

    /// Ask, and get the answer's channel: block on it off the main thread.
    pub fn ask(&self, ask: Ask) -> Receiver<Answer> {
        let (tx, rx) = channel();
        let _ = self.tx.send((ask, tx));
        rx
    }
}

fn answer(app: &mut App, ask: Ask) -> Result<Answer, String> {
    let e = |e: buffaflow_core::Error| e.to_string();
    match ask {
        Ask::ListRuns => {
            let page = app.engine.list_runs(&ListRunsQuery { limit: Some(200.0), ..Default::default() }).map_err(e)?;
            Ok(Answer::Runs(page.runs))
        }
        Ask::Load { run, seen } => {
            use buffaflow_core::Store;
            if seen > 0 && app.store.last_seq(&run).map_err(e)? == seen {
                return Ok(Answer::Unchanged);
            }
            let view = app.engine.get_run(&run).map_err(e)?.ok_or_else(|| format!("no run {run}"))?;
            let mut journal = Vec::new();
            let mut after = 0;
            loop {
                let before = journal.len();
                app.store
                    .read_lines(&run, after, 5000, &mut |line| {
                        let _: () = journal.push(parse_js(line)?);
                        Ok(())
                    })
                    .map_err(e)?;
                if journal.len() == before {
                    break;
                }
                after = journal.last().and_then(|v: &Value| v.get("seq")).and_then(|s| s.as_u64()).unwrap_or(u64::MAX);
            }
            Ok(Answer::Run(Box::new((view, journal))))
        }
        Ask::Retry { run, step } => {
            app.own(&run).map_err(e)?;
            app.engine.retry_step(&run, &step, Some(actor())).map_err(e)?;
            // Carry it on here until it ends or waits on something outside.
            app.settle(&run, 5_000.0).map_err(e)?;
            Ok(Answer::Done)
        }
        Ask::Reset { run, node } => {
            app.own(&run).map_err(e)?;
            app.engine.reset_to_node(&run, &node, Some(actor())).map_err(e)?;
            app.settle(&run, 5_000.0).map_err(e)?;
            Ok(Answer::Done)
        }
        Ask::Answer { run, id, payload } => {
            app.own(&run).map_err(e)?;
            app.engine.signal(&run, Signal { id, name: "answer".into(), payload: Some(payload) }).map_err(e)?;
            app.settle(&run, 5_000.0).map_err(e)?;
            Ok(Answer::Done)
        }
        // One owner, no sign-in.
        Ask::Scope(_) | Ask::SignIn => Ok(Answer::Done),
    }
}

/// A runs file's folder, `~` for home.
fn place(db: &std::path::Path) -> String {
    let folder = db.parent().map(|f| f.to_string_lossy().to_string()).unwrap_or_default();
    folder.replace(&std::env::var("HOME").unwrap_or_default(), "~")
}

/// A signal's id, new each time: a second click is a second answer, which the step no longer waits for.
pub fn signal_id() -> String {
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
    format!("desk_{ms:x}_{:x}", N.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
}

fn actor() -> Value {
    let name = std::env::var("USER").unwrap_or_else(|_| "desktop".into());
    parse_js(&format!(r#"{{"name":{},"via":"desktop"}}"#, buffaflow_core::to_json(&Value::String(name)))).unwrap_or(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Retries a failed run's step on a copy of a runs file: BFDESK_DB=<copy of runs.sqlite> BFDESK_RUN=<run> cargo
    /// test -- --ignored. It writes to that file.
    #[test]
    #[ignore]
    fn retry_appends_to_the_journal() {
        let (Ok(db), Ok(run)) = (std::env::var("BFDESK_DB"), std::env::var("BFDESK_RUN")) else { return };
        let engine = Engine::start(Open::Local { db: db.into(), host: std::env::var("BUFFAFLOW_HOST").ok() });
        let Answer::Run(b) = engine.ask(Ask::Load { run: run.clone(), seen: 0 }).recv().unwrap() else { panic!("load") };
        let before = b.1.len();
        let failed = b.0.steps.iter().find(|s| s.status.to_ascii_lowercase().ends_with("failed") && s.error.is_some()).unwrap().step.clone();
        match engine.ask(Ask::Retry { run: run.clone(), step: failed.clone() }).recv().unwrap() {
            Answer::Done => {}
            Answer::Failed(e) => panic!("retry: {e}"),
            _ => panic!("retry: an odd answer"),
        }
        let Answer::Run(b) = engine.ask(Ask::Load { run, seen: 0 }).recv().unwrap() else { panic!("load") };
        let added: Vec<String> =
            b.1[before..].iter().map(|e| format!("{} {}", buffaflow_core::to_json(e.get("type").unwrap()), buffaflow_core::to_json(e.get("step").unwrap_or(&Value::Null)))).collect();
        eprintln!("retried {failed}: {} entries added: {added:?}", b.1.len() - before);
        assert!(b.1.len() > before);
    }
}
