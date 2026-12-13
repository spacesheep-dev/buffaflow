//! `buffaflow host-check` against `buffaflow dev` in this process, and against a fake host that signs people in, which
//! breaks each rule of docs/hosts.md once: exactly that check fails.
use buffaflow::app::{App, Msg};
use buffaflow::host_check::{check, run, Outcome, CHECKS};
use buffaflow::http::{self, Reply, Request};
use buffaflow_core::json::{json, Value};
use buffaflow_core::{parse_js, to_json};
use std::net::TcpListener;
use std::sync::mpsc::channel;
use std::sync::Mutex;

fn serve(handle: impl Fn(Request, &str) -> Reply + Send + Sync + 'static) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let me = url.clone();
    std::thread::spawn(move || http::serve(listener, move |req| handle(req, &me)));
    url
}

fn reply(status: u16, headers: &[(&str, &str)], body: &str) -> Reply {
    Reply::Full { status, headers: headers.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(), body: body.as_bytes().to_vec() }
}

/// A host for the runs' steps: every step is done at once.
fn step_host() -> String {
    serve(|req, _| {
        let answer = match req.path.as_str() {
            "/buffaflow.v1.HostService/RunStep" => json!({ "done": { "outputs": {}, "port": "then" } }),
            "/buffaflow.v1.HostService/ListNodeTypes" => {
                let types: Vec<Value> = ["test.event", "test.work"]
                    .iter()
                    .map(|name| buffaflow::wire::node_type_to(&buffaflow_core::json::to_value(&buffaflow_core::testing::test_node_type(Some(&json!({ "test.work": {} })), name).unwrap())).unwrap())
                    .collect();
                json!({ "types": types })
            }
            _ => json!({}),
        };
        reply(200, &[("content-type", "application/json")], &to_json(&answer))
    })
}

/// `buffaflow dev` in this process, as main.rs's cmd_dev serves it. Its URL.
fn dev(runs: usize) -> String {
    let dir = std::env::temp_dir().join(format!("bf-host-check-{}-{runs}-{:?}", std::process::id(), std::thread::current().id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let host = step_host();
    let (ready, url) = channel();
    std::thread::spawn(move || {
        let mut app = App::open(&dir.join("runs.sqlite").to_string_lossy(), Some(host)).unwrap();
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
    let url: String = url.recv().unwrap();
    for i in 0..runs {
        let graph = json!({ "nodes": [{ "id": "go", "type": "test.event" }, { "id": "work", "type": "test.work" }], "wires": [{ "from": { "node": "go", "port": "then" }, "to": { "node": "work", "port": "run" } }], "version": "1" });
        let body = to_json(&json!({ "scope": "me", "workflow": format!("w{i}"), "graph": buffaflow::wire::graph_to(&graph).unwrap() }));
        let mut res = ureq::post(&format!("{url}/buffaflow.v1.EngineService/StartRun")).header("content-type", "application/json").send(body).unwrap();
        assert_eq!(res.status(), 200, "{}", res.body_mut().read_to_string().unwrap());
    }
    url
}

fn outcomes(checks: &[buffaflow::host_check::Check]) -> Vec<(&'static str, &'static str)> {
    checks
        .iter()
        .map(|c| {
            (
                c.name,
                match c.outcome {
                    Outcome::Pass(_) => "pass",
                    Outcome::Fail(_) => "fail",
                    Outcome::Skip(_) => "skip",
                },
            )
        })
        .collect()
}
fn failed(checks: &[buffaflow::host_check::Check]) -> Vec<&'static str> {
    checks.iter().filter(|c| c.failed()).map(|c| c.name).collect()
}

#[test]
fn buffaflow_dev_passes() {
    let url = dev(2);
    let checks = check(&url, Some("ss_not_for_dev"));
    let lines: Vec<String> = checks.iter().map(|c| c.line()).collect();
    assert_eq!(
        outcomes(&checks),
        [
            ("well-known", "pass"),
            ("cache-control", "pass"),
            ("shape", "pass"),
            ("contract", "pass"),
            ("https", "pass"),
            ("same origin", "skip"),
            ("WhoAmI", "pass"),
            ("ListRuns", "pass"),
            ("GetRun", "pass"),
            ("ListRunEvents", "pass"),
            ("unknown run", "pass"),
            ("made-up key", "skip"),
        ],
        "{lines:#?}"
    );
    assert!(lines[7].contains("2 run(s) on me"), "{}", lines[7]);
    assert_eq!(run(&url, None).1, 0);
    // An empty dev: nothing to read, which is no failure.
    let checks = check(&dev(0), None);
    assert_eq!(failed(&checks), Vec::<&str>::new());
    assert_eq!(checks.iter().filter(|c| matches!(c.outcome, Outcome::Skip(_))).map(|c| c.name).collect::<Vec<_>>(), ["same origin", "GetRun", "ListRunEvents", "made-up key"]);
}

const KEY: &str = "ss_the_right_key";

/// One rule a fake host breaks.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Break {
    Nothing,
    NoWellKnown,
    NoCache,
    StringContract,
    Contract2,
    NoPoll,
    PlainApi,
    PlainPoll,
    OtherOrigin,
    StartElsewhere,
    PollElsewhere,
    NoScopes,
    BadRow,
    OtherRun,
    BackwardsEvents,
    UnknownRun500,
    BadKey401,
}

/// A host that signs people in, as Spacesheep does: its api under /api/flow/{scope}, the key's calls only.
fn fake(b: Break) -> String {
    serve(move |req, me| {
        let json_reply = |status: u16, v: Value| reply(status, &[("content-type", "application/json")], &to_json(&v));
        if req.path == "/.well-known/buffaflow" {
            if b == Break::NoWellKnown {
                return reply(404, &[], "");
            }
            let api = match b {
                Break::PlainApi => "http://flows.example.com/api/flow/{scope}".to_string(),
                Break::OtherOrigin => format!("{}/api/flow/{{scope}}", me.replace("127.0.0.1", "localhost")),
                _ => format!("{me}/api/flow/{{scope}}"),
            };
            let mut doc = json!({ "contract": 1, "name": "Fake", "api": api, "connect": { "start": format!("{me}/api/gui/connect"), "poll": format!("{me}/api/gui/connect/poll") } });
            match b {
                Break::StringContract => doc["contract"] = json!("1"),
                Break::Contract2 => doc["contract"] = json!(2),
                Break::NoPoll => doc["connect"] = json!({ "start": format!("{me}/api/gui/connect") }),
                // A host without sign-in may put its api anywhere, but never in the clear.
                Break::PlainApi => _ = doc.as_object_mut().unwrap().remove("connect"),
                Break::PlainPoll => doc["connect"]["poll"] = json!("http://flows.example.com/poll"),
                // On this machine, so https passes, but on another origin than the host's.
                Break::StartElsewhere => doc["connect"]["start"] = json!(format!("{}/api/gui/connect", me.replace("127.0.0.1", "localhost"))),
                Break::PollElsewhere => doc["connect"]["poll"] = json!(format!("{}/api/gui/connect/poll", me.replace("127.0.0.1", "localhost"))),
                _ => {}
            }
            let cache: &[(&str, &str)] = if b == Break::NoCache { &[] } else { &[("cache-control", "public, max-age=300")] };
            return reply(200, &[&[("content-type", "application/json")], cache].concat(), &to_json(&doc));
        }
        // OtherOrigin's api is on localhost: the same server, so a key sent there would be seen.
        assert!(req.method == "POST", "a {} to {}: host-check only reads", req.method, req.path);
        let Some(method) = req.path.strip_prefix("/api/flow/user%3A1/buffaflow.v1.").or_else(|| req.path.strip_prefix("/api/flow/me/buffaflow.v1.")) else {
            return reply(404, &[], "");
        };
        if req.header("authorization") != Some(&format!("Bearer {KEY}")) {
            return if b == Break::BadKey401 { json_reply(401, json!({ "code": "unauthenticated", "message": "bad key" })) } else { reply(404, &[], "") };
        }
        let m = parse_js(std::str::from_utf8(&req.body).unwrap()).unwrap();
        let row = |run: &str, at: &str, status: &str| json!({ "run": run, "scope": "user:1", "workflow": "approval", "status": status, "startedAt": at, "updatedAt": at, "steps": 1 });
        let listed = if b == Break::BadRow { "RUN_STATUS_SLEEPY" } else { "RUN_STATUS_FAILED" };
        match method {
            "AccessService/WhoAmI" => json_reply(
                200,
                json!({ "name": "James", "email": "j@example.com", "scopes": if b == Break::NoScopes { json!([]) } else { json!([{ "scope": "user:1", "title": "You", "canChange": true }, { "scope": "team:2", "title": "Aurelio" }]) } }),
            ),
            "EngineService/ListRuns" => json_reply(200, json!({ "runs": [row("run_old", "2026-12-12T10:00:00Z", listed), row("run_new", "2026-12-13T10:00:00Z", listed)] })),
            "EngineService/GetRun" if m["run"] == "run_new" => {
                let run = if b == Break::OtherRun { "run_old" } else { "run_new" };
                json_reply(
                    200,
                    json!({ "run": { "index": row(run, "2026-12-13T10:00:00Z", "RUN_STATUS_FAILED"), "graph": { "nodes": [{ "id": "a", "type": "t" }] }, "steps": [{ "step": "a", "node": "a", "status": "STEP_STATUS_FAILED", "attempts": 1, "error": "boom" }], "lastSeq": 2 } }),
                )
            }
            "EngineService/GetRun" if b == Break::UnknownRun500 => json_reply(500, json!({ "code": "internal", "message": "internal error" })),
            "EngineService/GetRun" => json_reply(404, json!({ "code": "not_found", "message": format!("no run {}", m["run"].as_str().unwrap()) })),
            "EngineService/ListRunEvents" => {
                let (first, second) = if b == Break::BackwardsEvents { (2, 1) } else { (1, 2) };
                json_reply(
                    200,
                    json!({ "events": [
                    { "seq": first, "at": "2026-12-13T10:00:00Z", "runStarted": { "run": "run_new", "scope": "user:1", "format": 1 } },
                    { "seq": second, "at": "2026-12-13T10:00:01Z", "stepFailed": { "step": "a", "attempt": 1, "message": "boom", "runFails": {} } },
                ] }),
                )
            }
            other => panic!("host-check called {other}"),
        }
    })
}

#[test]
fn a_host_that_signs_people_in_passes_with_its_key() {
    let url = fake(Break::Nothing);
    let checks = check(&url, Some(KEY));
    let lines: Vec<String> = checks.iter().map(|c| c.line()).collect();
    assert_eq!(failed(&checks), Vec::<&str>::new(), "{lines:#?}");
    assert_eq!(checks.iter().map(|c| c.name).collect::<Vec<_>>(), CHECKS);
    assert!(lines.contains(&"pass  GetRun: run_new: failed, 1 step(s), lastSeq 2".to_string()), "{lines:#?}");
    assert!(lines.contains(&"pass  WhoAmI: James, 2 scope(s): user:1, team:2".to_string()), "{lines:#?}");
    // Without a key: the reads are skipped, saying why; a made-up key is still checked.
    let checks = check(&url, None);
    assert_eq!(failed(&checks), Vec::<&str>::new());
    assert_eq!(checks[6].line(), "skip  WhoAmI: the host signs people in: set BUFFAFLOW_HOST_KEY");
    assert_eq!(checks[11].line(), "pass  made-up key: 404");
}

#[test]
fn each_broken_rule_fails_its_check_once() {
    for (b, check_name) in [
        (Break::NoWellKnown, "well-known"),
        (Break::NoCache, "cache-control"),
        (Break::StringContract, "shape"),
        (Break::NoPoll, "shape"),
        (Break::Contract2, "contract"),
        (Break::PlainApi, "https"),
        (Break::PlainPoll, "https"),
        (Break::OtherOrigin, "same origin"),
        (Break::StartElsewhere, "same origin"),
        (Break::PollElsewhere, "same origin"),
        (Break::NoScopes, "WhoAmI"),
        (Break::BadRow, "ListRuns"),
        (Break::OtherRun, "GetRun"),
        (Break::BackwardsEvents, "ListRunEvents"),
        (Break::UnknownRun500, "unknown run"),
        (Break::BadKey401, "made-up key"),
    ] {
        let url = fake(b);
        let checks = check(&url, Some(KEY));
        let lines: Vec<String> = checks.iter().map(|c| c.line()).collect();
        assert_eq!(failed(&checks), [check_name], "{b:?}: {lines:#?}");
        assert_eq!(run(&url, Some(KEY)).1, 1, "{b:?}");
    }
    // Each sign-in URL off the host's origin is named.
    let line = |b: Break| check(&fake(b), Some(KEY)).into_iter().find(|c| c.name == "same origin").unwrap().line();
    assert!(line(Break::StartElsewhere).starts_with("fail  same origin: connect.start is on http://localhost:"), "{}", line(Break::StartElsewhere));
    assert!(line(Break::PollElsewhere).starts_with("fail  same origin: connect.poll is on http://localhost:"), "{}", line(Break::PollElsewhere));
}
