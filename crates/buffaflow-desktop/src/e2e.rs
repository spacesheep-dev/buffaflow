//! The hosted source end to end: `buffaflow dev` on a free port, a runs file in a temp folder and a small host for its
//! steps, read and changed through the Remote source as the window does: list runs, load a run, retry a failed step,
//! reset, answer an ask step. Then a host that signs people in, in front of it: the connect code, the kept key, the
//! scopes.
use crate::engine::{signal_id, Answer, Ask, Engine, Open, Phase, Ready, Sheet};
use crate::keys::{Keys, Memory};
use crate::model::{Buffer, State};
use crate::remote::{Hosted, Scope};
use buffaflow::app::{App, Msg};
use buffaflow::http::{self, Reply, Request};
use buffaflow_core::json::{json, Value};
use buffaflow_core::{parse_js, to_json, RunIndexRow, RunView};
use std::collections::{HashMap, VecDeque};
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

const WAIT: Duration = Duration::from_secs(10);

fn hosted(url: &str, key: Option<&str>, keys: &Arc<Memory>) -> Hosted {
    Hosted { url: url.into(), key: key.map(String::from), scope: "me".into(), keys: keys.clone(), device: "Buffaflow on Test Mac".into(), every: Duration::from_millis(20) }
}

/// The engine once the source is open.
fn ready(engine: &Engine) -> Ready {
    match engine.until(WAIT, |p| matches!(p, Phase::Ready(_) | Phase::Failed(_))) {
        Phase::Ready(r) => r,
        p => panic!("not ready: {p:?}"),
    }
}

/// A graph: an event, then `then`.
fn go(then: Value) -> Value {
    json!({ "nodes": [{ "id": "go", "type": "test.event" }, then], "wires": [{ "from": { "node": "go", "port": "then" }, "to": { "node": then["id"].clone(), "port": "run" } }], "version": "1" })
}

/// Through the Remote source, as the window asks: the same answers the local engine gives.
fn through_the_remote_source(dev: &str) {
    let flaky = start(dev, "build", go(json!({ "id": "work", "type": "test.flaky", "label": "Build" })));
    let asking = start(dev, "approval", go(json!({ "id": "ask", "type": "test.ask", "label": "Ship it?", "values": { "choices": ["approve", "reject"] } })));

    // Found, and who we are there: buffaflow dev says no sign-in, so the key isn't needed (nor sent, nor kept).
    let keys = Arc::new(Memory::default());
    let engine = Engine::start(Open::Remote(hosted(dev, Some("not-for-dev"), &keys)));
    let me = Scope { scope: "me".into(), title: "This Mac".into(), can_change: true };
    assert_eq!(ready(&engine), Ready { place: "This Mac".into(), scopes: vec![me], scope: "me".into(), can_change: true, name: "This Mac".into(), via: Some(crate::hosts::Via::Direct) });
    assert!(keys.0.lock().unwrap().is_empty());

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

/// A host that signs people in, in front of `buffaflow dev`: /.well-known/buffaflow with `connect`, connect codes whose
/// polls answer as `plan` says ("pending" once it's run out), WhoAmI with two owners, and every other call passed on to
/// dev when it carries a key the fake gave out.
#[derive(Default)]
struct Fake {
    plan: VecDeque<String>,
    /// connect.start's bodies.
    starts: Vec<Value>,
    /// "<code> <authorization>" of each poll.
    polls: Vec<String>,
    /// The keys it takes.
    keys: Vec<String>,
    /// "<scope> <call>" of each API call it took.
    calls: Vec<String>,
}

fn fake_host(dev: String) -> (String, Arc<Mutex<Fake>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let me = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let fake: Arc<Mutex<Fake>> = Default::default();
    let (url, state) = (me.clone(), fake.clone());
    let agent: ureq::Agent = ureq::Agent::config_builder().http_status_as_error(false).build().into();
    http::serve(listener, move |req: Request| {
        let reply = |status: u16, body: Value| Reply::Full { status, headers: vec![("content-type".into(), "application/json".into())], body: to_json(&body).into_bytes() };
        let mut f = state.lock().unwrap();
        match (req.method.as_str(), req.path.as_str()) {
            ("GET", "/.well-known/buffaflow") => {
                reply(200, json!({ "contract": 1, "name": "Fakehost", "api": format!("{me}/api/{{scope}}"), "connect": { "start": format!("{me}/connect"), "poll": format!("{me}/connect/poll") } }))
            }
            ("POST", "/connect") => {
                f.starts.push(parse_js(std::str::from_utf8(&req.body).unwrap()).unwrap());
                let n = f.starts.len();
                reply(
                    201,
                    json!({ "code": format!("c_{n}"), "digits": format!("48{n:02}"), "url": format!("{me}/confirm?code=c_{n}"), "poll_token": format!("pt_{n}"), "expires_at": "2026-12-13T12:00:00Z" }),
                )
            }
            ("GET", "/connect/poll") => {
                let seen = format!("{} {}", req.param("code").unwrap_or_default(), req.header("authorization").unwrap_or(""));
                f.polls.push(seen);
                match f.plan.pop_front().as_deref().unwrap_or("pending") {
                    "pending" => Reply::Full { status: 204, headers: vec![], body: vec![] },
                    "approved" => {
                        let key = format!("ss_new_{}", f.keys.len() + 1);
                        f.keys.push(key.clone());
                        reply(200, json!({ "state": "approved", "key": key, "email": "jo@fake.dev" }))
                    }
                    ended => reply(410, json!({ "state": ended })),
                }
            }
            (_, path) if path.starts_with("/api/") => {
                let key = req.header("authorization").and_then(|a| a.strip_prefix("Bearer ")).unwrap_or("");
                if !f.keys.iter().any(|k| k == key) {
                    return reply(401, json!({ "code": "unauthenticated", "message": "sign in" }));
                }
                let (scope, call) = path["/api/".len()..].split_once('/').unwrap();
                f.calls.push(format!("{scope} {call}"));
                if call == "buffaflow.v1.AccessService/WhoAmI" {
                    return reply(200, json!({ "name": "Jo", "email": "jo@fake.dev", "scopes": [{ "scope": "user:u1", "title": "You", "canChange": true }, { "scope": "team:t1", "title": "Ops" }] }));
                }
                drop(f);
                let mut res = agent.post(&format!("{dev}/{call}")).header("content-type", "application/json").send(&req.body[..]).unwrap();
                let status = res.status().as_u16();
                Reply::Full { status, headers: vec![("content-type".into(), "application/json".into())], body: res.body_mut().read_to_vec().unwrap() }
            }
            _ => reply(404, json!({})),
        }
    });
    (url, fake)
}

fn plan(fake: &Mutex<Fake>, steps: &[&str]) {
    fake.lock().unwrap().plan = steps.iter().map(|s| s.to_string()).collect();
}

/// The sheet once it shows code `digits` (and why it ended, when `ended`).
fn sheet(engine: &Engine, digits: &str, ended: bool) -> Sheet {
    match engine.until(WAIT, |p| matches!(p, Phase::SignIn(s) if s.digits == digits && s.ended.is_some() == ended)) {
        Phase::SignIn(s) if s.digits == digits => s,
        p => panic!("no sheet with code {digits}: {p:?}"),
    }
}

#[test]
fn signing_in_to_a_host_with_a_connect_code() {
    let dir = temp_dir("connect");
    let dev = dev_here(dir.join("runs.sqlite"), step_host());
    start(&dev, "build", json!({ "nodes": [{ "id": "go", "type": "test.event" }], "wires": [], "version": "1" }));
    let (url, fake) = fake_host(dev);
    let keys = Arc::new(Memory::default());
    let kept = || keys.get(&url);
    let pending = ["pending"; 12];

    // No key kept: the sheet with the code's digits, pending a while, then confirmed: the key kept for the host.
    plan(&fake, &[&pending[..], &["approved"]].concat());
    let engine = Engine::start(Open::Remote(hosted(&url, None, &keys)));
    assert_eq!(sheet(&engine, "4801", false), Sheet { host: "Fakehost".into(), digits: "4801".into(), url: format!("{url}/confirm?code=c_1"), ended: None });
    let r = ready(&engine);
    assert_eq!((r.place.as_str(), r.scope.as_str(), r.can_change), ("Fakehost · Jo", "me", true));
    assert_eq!(r.scopes.iter().map(|s| (s.title.as_str(), s.can_change)).collect::<Vec<_>>(), [("You", true), ("Ops", false)]);
    assert_eq!(kept().as_deref(), Some("ss_new_1"));
    {
        let f = fake.lock().unwrap();
        assert_eq!(f.starts, [json!({ "app": "buffaflow", "device": "Buffaflow on Test Mac", "version": env!("CARGO_PKG_VERSION") })]);
        assert_eq!((f.polls.len(), f.polls.iter().all(|p| p == "c_1 Bearer pt_1")), (13, true), "{:?}", f.polls);
    }
    // The runs, through the key; then the team's, where Jo is a member: no retry or reset.
    assert_eq!(runs(&engine).len(), 1);
    done(&engine, Ask::Scope("team:t1".into()));
    assert_eq!((engine.phase(), runs(&engine).len()), (Phase::Ready(Ready { scope: "team:t1".into(), can_change: false, ..r.clone() }), 1));
    assert_eq!(fake.lock().unwrap().calls.last().map(String::as_str), Some("team%3At1 buffaflow.v1.EngineService/ListRuns"));
    drop(engine);

    // The kept key: no sheet, no new code.
    let engine = Engine::start(Open::Remote(hosted(&url, None, &keys)));
    assert_eq!(ready(&engine).place, "Fakehost · Jo");
    assert_eq!(fake.lock().unwrap().starts.len(), 1);
    // The host revokes it: the next call is refused, the key forgotten, and the sheet is back; a new code signs in.
    fake.lock().unwrap().keys.clear();
    plan(&fake, &[&pending[..], &["approved"]].concat());
    match engine.ask(Ask::ListRuns).recv().unwrap() {
        Answer::Failed(e) => assert_eq!(e, "the host didn't take the key: sign in again"),
        _ => panic!("a revoked key"),
    }
    sheet(&engine, "4802", false);
    assert_eq!(kept(), None);
    ready(&engine);
    assert_eq!(kept().as_deref(), Some("ss_new_1"));
    drop(engine);

    // A code that expires, one turned down: each waits for "Get a new code"; asks meanwhile wait for the sign-in.
    keys.delete(&url);
    plan(&fake, &["expired"]);
    let engine = Engine::start(Open::Remote(hosted(&url, None, &keys)));
    assert_eq!(sheet(&engine, "4803", true).ended.as_deref(), Some("The code expired before it was confirmed."));
    assert!(matches!(engine.ask(Ask::ListRuns).recv().unwrap(), Answer::Failed(e) if e == "sign in first"));
    plan(&fake, &["denied"]);
    done(&engine, Ask::SignIn);
    assert_eq!(sheet(&engine, "4804", true).ended.as_deref(), Some("Turned down in the browser."));
    plan(&fake, &["approved"]);
    done(&engine, Ask::SignIn);
    ready(&engine);
    assert_eq!(kept().as_deref(), Some("ss_new_2"));
    drop(engine);

    // BFDESK_KEY wins: no sheet, nothing kept or forgotten; refused, it says so and the kept key stays.
    keys.delete(&url);
    fake.lock().unwrap().keys.push("ss_env".into());
    let engine = Engine::start(Open::Remote(hosted(&url, Some("ss_env"), &keys)));
    ready(&engine);
    assert_eq!(kept(), None);
    keys.set(&url, "ss_new_2").unwrap();
    let engine = Engine::start(Open::Remote(hosted(&url, Some("ss_wrong"), &keys)));
    assert_eq!(engine.until(WAIT, |p| matches!(p, Phase::Failed(_))), Phase::Failed("the host didn't take the key: sign in again".into()));
    assert_eq!(kept().as_deref(), Some("ss_new_2"));
    // Five codes in all, none for BFDESK_KEY: the first, after the revoke, expired, turned down, and the last.
    assert_eq!(fake.lock().unwrap().starts.len(), 5);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The fake host, to look at the window against: `cargo test a_fake_host_to_look_at -- --ignored --nocapture` prints its
/// URL and serves for BFDESK_FAKE_SECS (120): a failed run and one waiting on an answer, the key `ss_look` taken, and
/// codes that stay pending, or answer as BFDESK_FAKE_PLAN says ("expired", "pending,approved").
#[test]
#[ignore]
fn a_fake_host_to_look_at() {
    let dir = temp_dir("look");
    let dev = dev_here(dir.join("runs.sqlite"), step_host());
    start(&dev, "build", go(json!({ "id": "work", "type": "test.flaky", "label": "Build" })));
    start(&dev, "approval", go(json!({ "id": "ask", "type": "test.ask", "label": "Ship it?", "values": { "choices": ["approve", "reject"] } })));
    let (url, fake) = fake_host(dev);
    fake.lock().unwrap().keys.push("ss_look".into());
    if let Ok(steps) = std::env::var("BFDESK_FAKE_PLAN") {
        plan(&fake, &steps.split(',').collect::<Vec<_>>());
    }
    println!("fake host on {url}");
    std::thread::sleep(Duration::from_secs(std::env::var("BFDESK_FAKE_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(120)));
    let _ = std::fs::remove_dir_all(&dir);
}

/// A host as a person types it, with a path and no scheme: the app finds its /.well-known/buffaflow at the site's
/// root and goes straight in, as `buffaflow dev` signs nobody in.
#[test]
fn a_host_typed_with_a_path_and_no_scheme_goes_straight_in() {
    let dir = temp_dir("typed");
    let dev = dev_here(dir.join("runs.sqlite"), step_host());
    let address = crate::hosts::address(&format!("{}/flow", dev.trim_start_matches("http://"))).unwrap();
    assert_eq!(address, format!("{dev}/flow"));
    let keys = Arc::new(Memory::default());
    let r = ready(&Engine::start(Open::Remote(hosted(&address, None, &keys))));
    assert_eq!((r.name.as_str(), r.via), ("This Mac", Some(crate::hosts::Via::Direct)));
    assert!(keys.0.lock().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

/// The same for a host that signs people in: typed with a path, it asks for a connect code, and the key is kept for
/// the site, so the site's root opens with it too.
#[test]
fn a_host_typed_with_a_path_asks_for_a_code() {
    let dir = temp_dir("typed-code");
    let dev = dev_here(dir.join("runs.sqlite"), step_host());
    let (url, fake) = fake_host(dev);
    let keys = Arc::new(Memory::default());
    plan(&fake, &["approved"]);
    let engine = Engine::start(Open::Remote(hosted(&format!("{url}/flow"), None, &keys)));
    assert_eq!(sheet(&engine, "4801", false).host, "Fakehost");
    let r = ready(&engine);
    assert_eq!((r.name.as_str(), r.via), ("Fakehost", Some(crate::hosts::Via::Code)));
    assert_eq!(keys.get(&url).as_deref(), Some("ss_new_1"));
    drop(engine);
    assert_eq!(ready(&Engine::start(Open::Remote(hosted(&url, None, &keys)))).name, "Fakehost");
    assert_eq!(fake.lock().unwrap().starts.len(), 1, "no second code");
    let _ = std::fs::remove_dir_all(&dir);
}
