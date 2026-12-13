//! The hosted source end to end: `buffaflow dev` on a free port, a runs file in a temp folder and a small host for its
//! steps, read and changed through the Remote source as the window does: list runs, load a run, retry a failed step,
//! reset, answer an ask step.
use crate::engine::{signal_id, Answer, Ask, Engine, Open};
use crate::model::{Buffer, State};
use buffaflow::app::{App, Msg};
use buffaflow::http::{self, Reply, Request};
use buffaflow_core::json::{json, Value};
use buffaflow_core::{parse_js, to_json, RunIndexRow, RunView};
use std::collections::HashMap;
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn temp_dir(what: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("bfdesk-{what}-{}-{}", std::process::id(), signal_id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// A host for the runs' steps (HostService over Connect's JSON): `test.flaky` fails its first try and is done after;
/// `test.ask` waits on an answer, then is done with the answer's choice. Anything else is done at once.
fn step_host() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let tries: Arc<Mutex<HashMap<String, u32>>> = Default::default();
    http::serve(listener, move |req: Request| {
        let m = parse_js(std::str::from_utf8(&req.body).unwrap_or("{}")).unwrap_or(json!({}));
        let answer = match req.path.as_str() {
            "/buffaflow.v1.HostService/RunStep" => {
                let key = format!("{}/{}", m["run"].as_str().unwrap_or(""), m["step"].as_str().unwrap_or(""));
                let n = {
                    let mut tries = tries.lock().unwrap();
                    let n = tries.entry(key).or_default();
                    *n += 1;
                    *n
                };
                match (m["node"]["type"].as_str().unwrap_or(""), n) {
                    ("test.flaky", 1) => json!({ "failed": { "message": "the build broke", "retryable": false } }),
                    ("test.ask", _) if m.get("signal").is_none() => {
                        json!({ "wait": { "on": "GRAPH_WAIT_ON_ANSWER", "match": { "name": "answer", "where": { "ask": "deploy" } }, "timeout": "3600s" } })
                    }
                    ("test.ask", _) => json!({ "done": { "outputs": { "choice": m["signal"]["payload"]["choice"].clone() }, "port": "then" } }),
                    _ => json!({ "done": { "outputs": {}, "port": "then" } }),
                }
            }
            // The core's test types: an event, and the rest actions (run -> then, failed).
            "/buffaflow.v1.HostService/ListNodeTypes" => {
                let actions = json!({ "test.flaky": {}, "test.ask": {} });
                let types: Vec<Value> = ["test.event", "test.flaky", "test.ask"]
                    .iter()
                    .map(|name| buffaflow::wire::node_type_to(&buffaflow_core::json::to_value(&buffaflow_core::testing::test_node_type(Some(&actions), name).unwrap())).unwrap())
                    .collect();
                json!({ "types": types })
            }
            _ => json!({}),
        };
        Reply::Full { status: 200, headers: vec![("content-type".into(), "application/json".into())], body: to_json(&answer).into_bytes() }
    });
    url
}

/// `buffaflow dev` in this process: its App and loop, served as `buffaflow dev --port 0` serves them (main.rs's
/// cmd_dev). Its URL.
fn dev_here(db: PathBuf, host: String) -> String {
    let (ready, url) = channel();
    std::thread::spawn(move || {
        let mut app = App::open(&db.to_string_lossy(), Some(host)).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let _ = ready.send(format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port()));
        let tx = Mutex::new(app.tx.clone());
        http::serve(listener, move |req| {
            let (to, reply) = channel();
            let _ = tx.lock().unwrap().send(Msg::Http(req, to));
            reply.recv().unwrap()
        });
        app.serve()
    });
    url.recv().unwrap()
}

/// The `buffaflow` binary's `dev --port 0`, stopped when dropped.
struct DevBinary(std::process::Child);
impl Drop for DevBinary {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn dev_binary(bin: &str, db: PathBuf, host: String) -> (DevBinary, String) {
    use std::io::BufRead;
    let mut child = std::process::Command::new(bin)
        .args(["dev", "--port", "0", "--quiet", "--db", &db.to_string_lossy(), "--host", &host, "--workflows", &db.with_extension("workflows").to_string_lossy()])
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap_or_else(|e| panic!("{bin}: {e}"));
    let mut line = String::new();
    std::io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
    // "buffaflow dev on http://127.0.0.1:<port>  (…"
    let url = line.split_whitespace().nth(3).unwrap_or_else(|| panic!("buffaflow dev said: {line}")).to_string();
    (DevBinary(child), url)
}

/// Start a run through dev's API (the app doesn't start runs yet).
fn start(dev: &str, workflow: &str, graph: Value) -> String {
    let body = to_json(&json!({ "scope": "me", "workflow": workflow, "graph": buffaflow::wire::graph_to(&graph).unwrap() }));
    let mut res = ureq::post(&format!("{dev}/buffaflow.v1.EngineService/StartRun")).header("content-type", "application/json").send(body).unwrap();
    parse_js(&res.body_mut().read_to_string().unwrap()).unwrap()["run"].as_str().unwrap().to_string()
}

fn runs(engine: &Engine) -> Vec<RunIndexRow> {
    match engine.ask(Ask::ListRuns).recv().unwrap() {
        Answer::Runs(rows) => rows,
        Answer::Failed(e) => panic!("ListRuns: {e}"),
        _ => panic!("ListRuns: an odd answer"),
    }
}
fn load(engine: &Engine, run: &str) -> (RunView, Vec<Value>) {
    match engine.ask(Ask::Load { run: run.into(), seen: 0 }).recv().unwrap() {
        Answer::Run(b) => *b,
        Answer::Failed(e) => panic!("Load {run}: {e}"),
        _ => panic!("Load {run}: an odd answer"),
    }
}
fn done(engine: &Engine, ask: Ask) {
    match engine.ask(ask).recv().unwrap() {
        Answer::Done => {}
        Answer::Failed(e) => panic!("{e}"),
        _ => panic!("an odd answer"),
    }
}
/// The run once `ready` says so: the host answers its steps a moment later.
fn until(engine: &Engine, run: &str, what: &str, ready: impl Fn(&RunView, &[Value]) -> bool) -> (RunView, Vec<Value>) {
    let by = Instant::now() + Duration::from_secs(10);
    loop {
        let (view, journal) = load(engine, run);
        if ready(&view, &journal) {
            return (view, journal);
        }
        assert!(Instant::now() < by, "{run}: not {what} after 10s: {} {:?}", view.index.status, journal.last());
        std::thread::sleep(Duration::from_millis(50));
    }
}
fn resets(journal: &[Value], by: &str) -> usize {
    journal.iter().filter(|e| e["type"] == "step_reset" && e["by"] == by).count()
}

/// Through the Remote source, as the window asks: the same answers the local engine gives.
fn through_the_remote_source(dev: &str) {
    let go = |then: Value| json!({ "nodes": [{ "id": "go", "type": "test.event" }, then], "wires": [{ "from": { "node": "go", "port": "then" }, "to": { "node": then["id"].clone(), "port": "run" } }], "version": "1" });
    let flaky = start(dev, "build", go(json!({ "id": "work", "type": "test.flaky", "label": "Build" })));
    let asking = start(dev, "approval", go(json!({ "id": "ask", "type": "test.ask", "label": "Ship it?", "values": { "choices": ["approve", "reject"] } })));

    // Found, and who we are there: buffaflow dev says no sign-in, so the key isn't needed (nor sent).
    let engine = Engine::start(Open::Remote { url: dev.into(), key: Some("not-for-dev".into()), scope: "me".into() }).unwrap();
    assert_eq!(engine.place, "This Mac");

    // The run list, then a run that failed: its buffer, the failure under the cursor.
    until(&engine, &flaky, "failed", |v, _| v.index.status == "failed");
    until(&engine, &asking, "waiting", |v, _| v.index.status == "waiting");
    let mut listed: Vec<(String, String)> = runs(&engine).into_iter().map(|r| (r.workflow, r.status)).collect();
    listed.sort();
    assert_eq!(listed, [("approval".to_string(), "waiting".to_string()), ("build".into(), "failed".into())]);
    let (view, journal) = load(&engine, &flaky);
    assert_eq!(journal.len() as u64, view.last_seq);
    let b = Buffer::new(&view, &journal);
    let failure = b.first_failure().expect("a failed line");
    let d = b.detail(&b.lines[failure]);
    assert_eq!((d.title.as_str(), d.error.as_deref(), d.state), ("Build", Some("the build broke"), State::Failed));
    // Nothing new since: no journal is read again.
    assert!(matches!(engine.ask(Ask::Load { run: flaky.clone(), seen: view.last_seq }).recv().unwrap(), Answer::Unchanged));

    // Retry the failed step: the host takes it this time, and the run is done.
    done(&engine, Ask::Retry { run: flaky.clone(), step: d.step.clone().unwrap() });
    let (_, journal) = until(&engine, &flaky, "done after the retry", |v, _| v.index.status == "done");
    assert_eq!(resets(&journal, "retry"), 1);
    // Reset from it: it runs again, and is done again.
    done(&engine, Ask::Reset { run: flaky.clone(), node: "work".into() });
    until(&engine, &flaky, "reset and done", |v, j| v.index.status == "done" && resets(j, "reset") == 1);

    // The ask step: its choices, as the detail pane offers them; the first sent as the answer.
    let (view, journal) = load(&engine, &asking);
    let b = Buffer::new(&view, &journal);
    let line = b.lines.iter().find(|l| l.step.as_deref() == Some("ask")).unwrap();
    let answers = b.detail(line).answers;
    assert_eq!(answers.iter().map(|c| c.label.as_str()).collect::<Vec<_>>(), ["Approve", "Reject"]);
    assert_eq!(answers[0].payload, json!({ "ask": "deploy", "choice": "approve" }));
    done(&engine, Ask::Answer { run: asking.clone(), id: signal_id(), payload: answers[0].payload.clone() });
    let (view, journal) = until(&engine, &asking, "done after the answer", |v, _| v.index.status == "done");
    assert!(journal.iter().any(|e| e["type"] == "signal_received" && e["signal"]["name"] == "answer"), "{journal:?}");
    let ask = view.steps.iter().find(|s| s.step == "ask").unwrap();
    assert_eq!(ask.status, "done");

    // A run that isn't there: the host's own words.
    match engine.ask(Ask::Load { run: "run_nope".into(), seen: 0 }).recv().unwrap() {
        Answer::Failed(e) => assert_eq!(e, "no run run_nope"),
        _ => panic!("a run that isn't there"),
    }
}

#[test]
fn a_hosted_source_on_buffaflow_dev() {
    let dir = temp_dir("dev");
    let dev = dev_here(dir.join("runs.sqlite"), step_host());
    through_the_remote_source(&dev);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The same against the built binary: (cd crates && cargo build -p buffaflow), then in crates/buffaflow-desktop
/// `cargo test a_hosted_source_on_the_buffaflow_binary -- --ignored` (BUFFAFLOW_BIN: another binary).
#[test]
#[ignore]
fn a_hosted_source_on_the_buffaflow_binary() {
    let bin = std::env::var("BUFFAFLOW_BIN").unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/../target/debug/buffaflow").to_string());
    let dir = temp_dir("bin");
    let (_dev, url) = dev_binary(&bin, dir.join("runs.sqlite"), step_host());
    through_the_remote_source(&url);
    let _ = std::fs::remove_dir_all(&dir);
}
