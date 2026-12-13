//! Where runs come from, on a thread of its own: the engine in this process (`buffaflow::app::App` holds `Rc`s, so it
//! never crosses threads), or a host over HTTPS (remote.rs), whose calls block. The window sends it requests and gets
//! each answer on a channel.
use crate::remote::Remote;
use buffaflow::app::App;
use buffaflow_core::json::Value;
use buffaflow_core::{parse_js, ListRunsQuery, RunIndexRow, RunView, Signal};
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver, Sender};

/// What to open.
pub enum Open {
    /// A project's runs file, run by the engine in this process; `host` runs its steps (BUFFAFLOW_HOST).
    Local { db: PathBuf, host: Option<String> },
    /// A host at a URL (docs/hosts.md), with a key when it signs people in, and the scope to open (`me`: the
    /// caller's own).
    Remote { url: String, key: Option<String>, scope: String },
}

/// Where the runs are, once open: one, for the thread's life, so its size doesn't matter.
#[allow(clippy::large_enum_variant)]
enum Source {
    Local(App),
    Remote(Remote),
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
    /// Where the runs are, for the status bar: the folder, or "Spacesheep · James".
    pub place: String,
}

impl Engine {
    /// Open the runs file, or find the host and ask who the key is there: an error says why it can't.
    pub fn start(open: Open) -> Result<Engine, String> {
        let (tx, rx) = channel::<(Ask, Sender<Answer>)>();
        let (ready_tx, ready_rx) = channel();
        std::thread::Builder::new()
            .name("buffaflow-engine".into())
            .spawn(move || {
                let opened = match open {
                    Open::Local { db, host } => App::open(&db.to_string_lossy(), host).map(Source::Local).map_err(|e| e.to_string()),
                    Open::Remote { url, key, scope } => Remote::open(&url, key, &scope).map(Source::Remote),
                };
                let mut source = match opened {
                    Ok(source) => {
                        let _ = ready_tx.send(Ok(match &source {
                            Source::Local(app) => {
                                let folder = std::path::Path::new(&app.db).parent().map(|f| f.to_string_lossy().to_string()).unwrap_or_default();
                                folder.replace(&std::env::var("HOME").unwrap_or_default(), "~")
                            }
                            Source::Remote(r) => r.label(),
                        }));
                        source
                    }
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                        return;
                    }
                };
                for (ask, reply) in rx {
                    let answered = match &mut source {
                        Source::Local(app) => answer(app, ask),
                        Source::Remote(remote) => remote.answer(ask),
                    };
                    let _ = reply.send(answered.unwrap_or_else(Answer::Failed));
                }
            })
            .map_err(|e| e.to_string())?;
        let place = ready_rx.recv().map_err(|e| e.to_string())??;
        Ok(Engine { tx, place })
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
                app.store.read_lines(&run, after, 5000, &mut |line| {
                    let _: () = journal.push(parse_js(line)?);
                    Ok(())
                }).map_err(e)?;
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
    }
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
        let engine = Engine::start(Open::Local { db: db.into(), host: std::env::var("BUFFAFLOW_HOST").ok() }).unwrap();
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
