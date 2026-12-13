//! `buffaflow host-check <url>`: does a host serve what the desktop app reads (docs/hosts.md, contract 1)? Read-only:
//! it GETs the well-known and makes only read calls (WhoAmI, ListRuns, GetRun, ListRunEvents), never a write.
use crate::wire;
use buffaflow_core::json::{json, Value};
use buffaflow_core::{parse_js, to_json};
use sha2::{Digest, Sha256};
use std::time::Duration;

/// The contract this checks.
const CONTRACT: u64 = 1;

/// The scheme and authority of a URL, lower-cased, without a path: "https://spacesheep.dev".
pub fn origin(url: &str) -> Result<String, String> {
    let (scheme, rest) = url.trim().split_once("://").ok_or_else(|| format!("{url}: not a URL (https://…)"))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err(format!("{url}: not a host's URL"));
    }
    Ok(format!("{}://{}", scheme.to_ascii_lowercase(), authority.to_ascii_lowercase()))
}

/// HTTPS, or plain HTTP to this machine only (localhost, 127.0.0.1, [::1]): a key never goes out in the clear.
pub fn allowed(url: &str) -> Result<(), String> {
    let o = origin(url)?;
    if o.starts_with("https://") {
        return Ok(());
    }
    let Some(authority) = o.strip_prefix("http://") else { return Err(format!("{url}: only https:// (or http:// to this machine)")) };
    let name = if authority.starts_with('[') { authority.split(']').next().map(|h| format!("{h}]")).unwrap_or_default() } else { authority.split(':').next().unwrap_or("").to_string() };
    if matches!(name.as_str(), "localhost" | "127.0.0.1" | "[::1]") {
        Ok(())
    } else {
        Err(format!("{url}: not https; plain http only to this machine (localhost, 127.0.0.1, [::1])"))
    }
}

/// A scope as it goes in a URL's path: "user:abc" -> "user%3Aabc".
pub fn encode(scope: &str) -> String {
    scope.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    Pass(String),
    Fail(String),
    Skip(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Check {
    pub name: &'static str,
    pub outcome: Outcome,
}

impl Check {
    /// "pass  well-known: 200, JSON"
    pub fn line(&self) -> String {
        let (word, why) = match &self.outcome {
            Outcome::Pass(w) => ("pass", w),
            Outcome::Fail(w) => ("fail", w),
            Outcome::Skip(w) => ("skip", w),
        };
        format!("{word}  {}: {why}", self.name)
    }
    pub fn failed(&self) -> bool {
        matches!(self.outcome, Outcome::Fail(_))
    }
}

struct Report(Vec<Check>);
impl Report {
    fn pass(&mut self, name: &'static str, why: impl Into<String>) {
        self.0.push(Check { name, outcome: Outcome::Pass(why.into()) });
    }
    fn fail(&mut self, name: &'static str, why: impl Into<String>) {
        self.0.push(Check { name, outcome: Outcome::Fail(why.into()) });
    }
    fn skip(&mut self, names: &[&'static str], why: &str) {
        self.0.extend(names.iter().map(|&name| Check { name, outcome: Outcome::Skip(why.into()) }));
    }
    fn result(&mut self, name: &'static str, r: Result<String, String>) -> bool {
        match r {
            Ok(w) => self.pass(name, w),
            Err(w) => self.fail(name, w),
        }
        self.0.last().is_some_and(|c| !c.failed())
    }
}

/// Every check, in order: the well-known's, then the calls'.
pub const CHECKS: [&str; 12] = ["well-known", "cache-control", "shape", "contract", "https", "same origin", "WhoAmI", "ListRuns", "GetRun", "ListRunEvents", "unknown run", "made-up key"];
const CALLS: [&str; 6] = ["WhoAmI", "ListRuns", "GetRun", "ListRunEvents", "unknown run", "made-up key"];

fn clip(body: &str) -> String {
    let b = body.trim();
    if b.is_empty() {
        "no body".into()
    } else {
        b.chars().take(200).collect()
    }
}

/// 16 random-looking bytes as hex, from the clock and the process: a made-up run id or key nobody has.
fn made_up() -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    Sha256::digest(format!("{nanos}/{}", std::process::id())).iter().take(16).map(|b| format!("{b:02x}")).collect()
}

/// A call's answer: status, body, and a header asked for.
struct Got {
    status: u16,
    body: String,
    header: Option<String>,
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder().http_status_as_error(false).max_redirects(0).timeout_global(Some(Duration::from_secs(30))).user_agent("buffaflow-host-check").build().into()
}

fn get(agent: &ureq::Agent, url: &str, header: &str) -> Result<Got, String> {
    let mut res = agent.get(url).call().map_err(|e| format!("can't reach {url}: {e}"))?;
    let header = res.headers().get(header).and_then(|v| v.to_str().ok()).map(String::from);
    Ok(Got { status: res.status().as_u16(), body: res.body_mut().read_to_string().map_err(|e| format!("{url}: {e}"))?, header })
}

fn post(agent: &ureq::Agent, url: &str, key: Option<&str>, body: &Value) -> Result<Got, String> {
    let mut req = agent.post(url).header("content-type", "application/json").header("connect-protocol-version", "1");
    if let Some(key) = key {
        req = req.header("authorization", &format!("Bearer {key}"));
    }
    let mut res = req.send(to_json(body)).map_err(|e| format!("can't reach {url}: {e}"))?;
    Ok(Got { status: res.status().as_u16(), body: res.body_mut().with_config().limit(64 * 1024 * 1024).read_to_string().map_err(|e| format!("{url}: {e}"))?, header: None })
}

/// A unary call's JSON, or why not.
fn ok_json(method: &str, got: Result<Got, String>) -> Result<Value, String> {
    let got = got?;
    if got.status != 200 {
        return Err(format!("{method} answered {}: {}", got.status, clip(&got.body)));
    }
    parse_js(&got.body).ok().filter(Value::is_object).ok_or_else(|| format!("{method}: the answer isn't a JSON object: {}", clip(&got.body)))
}

fn url_ok(what: &str, v: Option<&Value>) -> Result<String, String> {
    let s = v.and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(|| format!("{what}: a non-empty string"))?;
    origin(s).map(|_| s.to_string()).map_err(|e| format!("{what}: {e}"))
}

/// The well-known's shape: (name, api, connect's start and poll when it signs people in).
type Shape = (String, String, Option<(String, String)>);
fn shape(doc: &Value) -> Result<Shape, String> {
    let contract = doc.get("contract").ok_or("no contract")?;
    if contract.as_u64().is_none() {
        return Err(format!("contract: a whole number, not {}", to_json(contract)));
    }
    let name = doc.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).ok_or("name: a non-empty string")?;
    let api = url_ok("api", doc.get("api"))?;
    let connect = match doc.get("connect") {
        None => None,
        Some(c) if c.is_object() => Some((url_ok("connect.start", c.get("start"))?, url_ok("connect.poll", c.get("poll"))?)),
        Some(c) => return Err(format!("connect: an object with start and poll, not {}", to_json(c))),
    };
    Ok((name.into(), api, connect))
}

/// WhoAmI's answer: its scopes, the caller's own first.
fn who(m: &Value) -> Result<(String, Vec<String>), String> {
    let name = wire::field(m, "name").and_then(Value::as_str).filter(|n| !n.is_empty()).ok_or("name: a non-empty string (a display name, else the email)")?;
    if wire::field(m, "email").is_some_and(|e| !e.is_string()) {
        return Err("email: a string".into());
    }
    let scopes = wire::field(m, "scopes").and_then(Value::as_array).filter(|s| !s.is_empty()).ok_or("scopes: at least one (the caller's own)")?;
    let mut out = vec![];
    for (i, s) in scopes.iter().enumerate() {
        let scope = wire::field(s, "scope").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or(format!("scopes[{i}].scope: a non-empty string"))?;
        wire::field(s, "title").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or(format!("scopes[{i}].title: a non-empty string"))?;
        if wire::field(s, "canChange").is_some_and(|c| !c.is_boolean()) {
            return Err(format!("scopes[{i}].canChange: true or false"));
        }
        out.push(scope.to_string());
    }
    Ok((name.into(), out))
}

/// Check the host at `url`. `key` goes only to a host that signs people in, on its own origin.
pub fn check(url: &str, key: Option<&str>) -> Vec<Check> {
    let mut r = Report(vec![]);
    let agent = agent();
    let doc_url = match origin(url) {
        Ok(o) => format!("{o}/.well-known/buffaflow"),
        Err(e) => {
            r.fail("well-known", e);
            r.skip(&CHECKS[1..], "no well-known");
            return r.0;
        }
    };
    let doc = match get(&agent, &doc_url, "cache-control") {
        Ok(got) if got.status == 200 => match parse_js(&got.body).ok().filter(Value::is_object) {
            Some(doc) => {
                r.pass("well-known", format!("200 from {doc_url}"));
                let cc = got.header.unwrap_or_default();
                let parts: Vec<String> = cc.split(',').map(|p| p.trim().to_ascii_lowercase()).collect();
                if parts.iter().any(|p| p == "public") && parts.iter().any(|p| p == "max-age=300") {
                    r.pass("cache-control", cc);
                } else {
                    r.fail("cache-control", format!("want \"public, max-age=300\", got {}", if cc.is_empty() { "none".into() } else { format!("\"{cc}\"") }));
                }
                doc
            }
            None => {
                r.fail("well-known", format!("{doc_url}: not a JSON object: {}", clip(&got.body)));
                r.skip(&CHECKS[1..], "no well-known");
                return r.0;
            }
        },
        Ok(got) => {
            r.fail("well-known", format!("{doc_url} answered {}: {}", got.status, clip(&got.body)));
            r.skip(&CHECKS[1..], "no well-known");
            return r.0;
        }
        Err(e) => {
            r.fail("well-known", e);
            r.skip(&CHECKS[1..], "no well-known");
            return r.0;
        }
    };

    let Some((_, api, connect)) = (match shape(&doc) {
        Ok(s) => {
            r.pass("shape", format!("{}, api {}{}", s.0, s.1, if s.2.is_some() { ", connect" } else { ", no connect" }));
            Some(s)
        }
        Err(e) => {
            r.fail("shape", e);
            None
        }
    }) else {
        r.skip(&CHECKS[3..], "the well-known's shape is wrong");
        return r.0;
    };
    let contract = doc["contract"].as_u64().unwrap_or(0);
    r.result("contract", if contract == CONTRACT { Ok(format!("{CONTRACT}")) } else { Err(format!("{contract}: this checks contract {CONTRACT}")) });
    let mut urls = vec![("api", api.as_str())];
    if let Some((start, poll)) = &connect {
        urls.extend([("connect.start", start.as_str()), ("connect.poll", poll.as_str())]);
    }
    let https = r.result("https", urls.iter().try_for_each(|(what, u)| allowed(u).map_err(|e| format!("{what}: {e}"))).map(|_| "https, or this machine".into()));
    let same = match &connect {
        None => {
            r.skip(&["same origin"], "doesn't sign people in (no connect)");
            true
        }
        // A URL in the clear is on another origin too: one fault, one failed check.
        Some(_) if !https => {
            r.skip(&["same origin"], "a URL isn't https");
            false
        }
        // The key goes to api and comes from connect.poll; connect.start begins the sign-in: all on the host's own origin.
        Some(_) => {
            let h = origin(url).unwrap_or_default();
            let other = urls.iter().map(|(what, u)| (what, origin(u).unwrap_or_default())).find(|(_, o)| *o != h);
            r.result(
                "same origin",
                match other {
                    None => Ok(format!("api, connect.start and connect.poll on {h}")),
                    Some((what, o)) => Err(format!("{what} is on {o}, the host is {h}: the key goes only to the host it was made for, and comes only from it")),
                },
            )
        }
    };
    if !https || !same {
        r.skip(&CALLS, "no calls to an api the app would refuse");
        return r.0;
    }

    let base = api.trim_end_matches('/').to_string();
    let call_url = |scope: &str, service: &str, method: &str| format!("{}/buffaflow.v1.{service}/{method}", base.replace("{scope}", &encode(scope)));
    let signs_in = connect.is_some();
    // A host without sign-in gets no key, as the app sends none.
    let key = key.filter(|k| !k.is_empty() && signs_in);
    if signs_in && key.is_none() {
        r.skip(&CALLS[..5], "the host signs people in: set BUFFAFLOW_HOST_KEY");
    } else {
        reads(&mut r, &agent, key, &call_url);
    }

    if signs_in {
        let fake = format!("ss_{}", made_up());
        r.result(
            "made-up key",
            post(&agent, &call_url("me", "AccessService", "WhoAmI"), Some(&fake), &json!({})).and_then(|g| match g.status {
                404 => Ok("404".into()),
                s => Err(format!("want 404 (no hint the scope exists), got {s}: {}", clip(&g.body))),
            }),
        );
    } else {
        r.skip(&["made-up key"], "doesn't sign people in (no connect)");
    }
    r.0
}

/// The read calls, on the caller's own scope.
fn reads(r: &mut Report, agent: &ureq::Agent, key: Option<&str>, call_url: &dyn Fn(&str, &str, &str) -> String) {
    let scopes = match ok_json("WhoAmI", post(agent, &call_url("me", "AccessService", "WhoAmI"), key, &json!({}))).and_then(|m| who(&m)) {
        Ok((name, scopes)) => {
            r.pass("WhoAmI", format!("{name}, {} scope(s): {}", scopes.len(), scopes.join(", ")));
            scopes
        }
        Err(e) => {
            r.fail("WhoAmI", e);
            vec!["me".into()]
        }
    };
    let scope = scopes[0].as_str();
    let rows = ok_json("ListRuns", post(agent, &call_url(scope, "EngineService", "ListRuns"), key, &json!({ "limit": 20 }))).and_then(|m| {
        let rows = wire::field(&m, "runs").map_or(Ok(vec![]), |v| v.as_array().cloned().ok_or("runs: a list".to_string()))?;
        rows.iter().map(|row| wire::index_row_from(row).map_err(|e| format!("a run row: {e}: {}", clip(&to_json(row))))).collect::<Result<Vec<_>, _>>()
    });
    let newest = match rows {
        Ok(rows) => {
            r.pass("ListRuns", format!("{} run(s) on {scope}", rows.len()));
            rows.into_iter().max_by(|a, b| a["startedAt"].as_f64().unwrap_or(0.0).total_cmp(&b["startedAt"].as_f64().unwrap_or(0.0))).and_then(|row| row["run"].as_str().map(String::from))
        }
        Err(e) => {
            r.fail("ListRuns", e);
            None
        }
    };
    match newest {
        None => r.skip(&["GetRun", "ListRunEvents"], "no run to read"),
        Some(run) => {
            let view = ok_json("GetRun", post(agent, &call_url(scope, "EngineService", "GetRun"), key, &json!({ "run": run }))).and_then(|m| {
                let view = wire::run_view_from(wire::field(&m, "run").ok_or("no run in the answer")?).map_err(|e| e.to_string())?;
                match view["index"]["run"].as_str() {
                    Some(got) if got == run => Ok(view),
                    got => Err(format!("asked for {run}, got {}", got.unwrap_or("none"))),
                }
            });
            let last_seq = match view {
                Ok(v) => {
                    let last = v["lastSeq"].as_f64().unwrap_or(0.0) as u64;
                    r.pass("GetRun", format!("{run}: {}, {} step(s), lastSeq {last}", v["index"]["status"].as_str().unwrap_or(""), v["steps"].as_array().map_or(0, Vec::len)));
                    Some(last)
                }
                Err(e) => {
                    r.fail("GetRun", e);
                    None
                }
            };
            let events = ok_json("ListRunEvents", post(agent, &call_url(scope, "EngineService", "ListRunEvents"), key, &json!({ "run": run, "afterSeq": 0, "limit": 100 }))).and_then(|m| {
                let events = wire::field(&m, "events").map_or(Ok(vec![]), |v| v.as_array().cloned().ok_or("events: a list".to_string()))?;
                let mut after = 0;
                for e in &events {
                    let entry = wire::entry_from(e).map_err(|err| format!("an entry: {err}: {}", clip(&to_json(e))))?;
                    let seq = entry["seq"].as_f64().unwrap_or(0.0) as u64;
                    if seq <= after || last_seq.is_some_and(|l| seq > l) {
                        return Err(format!("entry seq {seq} after {after}: seqs go up from 1{}", last_seq.map_or(String::new(), |l| format!(" to lastSeq {l}"))));
                    }
                    after = seq;
                }
                Ok(events.len())
            });
            r.result("ListRunEvents", events.map(|n| format!("{n} entr{} of {run}", if n == 1 { "y" } else { "ies" })));
        }
    }
    let nope = format!("run_hostcheck_{}", made_up());
    r.result(
        "unknown run",
        post(agent, &call_url(scope, "EngineService", "GetRun"), key, &json!({ "run": nope })).and_then(|g| {
            let code = parse_js(&g.body).ok().and_then(|v| v.get("code").and_then(Value::as_str).map(String::from));
            match (g.status, code.as_deref()) {
                (404, Some("not_found")) => Ok("404 not_found".into()),
                (404, None) if g.body.trim().is_empty() => Ok("404, no body".into()),
                (s, c) => Err(format!("want 404 not_found, got {s} {}", c.map_or_else(|| clip(&g.body), String::from))),
            }
        }),
    );
}

/// The checks' lines and the exit code: 1 when any failed.
pub fn run(url: &str, key: Option<&str>) -> (Vec<String>, i32) {
    let checks = check(url, key);
    (checks.iter().map(Check::line).collect(), i32::from(checks.iter().any(Check::failed)))
}
