//! The engine, in this process, on a thread of its own: `buffaflow::app::App` holds `Rc`s, so it never crosses
//! threads. The window sends it requests and gets each answer on a channel.
use buffaflow::app::App;
use buffaflow_core::json::Value;
use buffaflow_core::{parse_js, ListRunsQuery, RunIndexRow, RunView};
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver, Sender};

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
}

impl Engine {
    /// `db` is the project's runs file; `host` the URL of the host that runs steps (BUFFAFLOW_HOST).
    pub fn start(db: PathBuf, host: Option<String>) -> Result<Engine, String> {
        let (tx, rx) = channel::<(Ask, Sender<Answer>)>();
        let (ready_tx, ready_rx) = channel();
        std::thread::Builder::new()
            .name("buffaflow-engine".into())
            .spawn(move || {
                let mut app = match App::open(&db.to_string_lossy(), host) {
                    Ok(app) => {
                        let _ = ready_tx.send(Ok(()));
                        app
                    }
                    Err(e) => {
                        let _ = ready_tx.send(Err(e.to_string()));
                        return;
                    }
                };
                for (ask, reply) in rx {
                    let _ = reply.send(answer(&mut app, ask).unwrap_or_else(Answer::Failed));
                }
            })
            .map_err(|e| e.to_string())?;
        ready_rx.recv().map_err(|e| e.to_string())??;
        Ok(Engine { tx })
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
    }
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
        let engine = Engine::start(db.into(), std::env::var("BUFFAFLOW_HOST").ok()).unwrap();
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
