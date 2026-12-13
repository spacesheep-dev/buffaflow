//! A hosted source: a host's flows over Connect with JSON (docs/hosts.md), on the engine thread. The app knows only
//! that contract, never which host it is: Spacesheep, or `buffaflow dev` on this machine. It finds the host, signs in
//! with a connect code when the host asks for one, and keeps the key in the Keychain (keys.rs).
use crate::engine::{set, Answer, Ask, Phase, Ready, Shared, Sheet};
use crate::keys::Keys;
use buffaflow::wire;
use buffaflow_core::json::{from_value, json, Value};
use buffaflow_core::{parse_js, to_json, RunIndexRow, RunView};
use std::fmt;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// The contract this app speaks: a host that needs a newer one is refused.
const CONTRACT: u64 = 1;
/// The most a run list asks for, as the local source.
const RUNS: u64 = 200;
/// A journal page, as ListRunEvents gives them at most.
const EVENTS_PAGE: u64 = 5000;
/// A busy host that doesn't say how long to wait (retry-after): this long, in seconds.
const BUSY_SECS: u64 = 10;

/// What a host's /.well-known/buffaflow says, read and checked.
#[derive(Clone, Debug, PartialEq)]
pub struct Found {
    /// The host's name, for the window ("Spacesheep", "This Mac").
    pub name: String,
    /// The host's origin, as the app was given it: its key's account in the Keychain.
    pub origin: String,
    /// The API's base URL as the host gives it, `{scope}` and all.
    pub template: String,
    /// The API's base URL, its `{scope}` filled in.
    pub api: String,
    /// Where to sign in (section 2), when the host signs people in: then every call carries the key.
    pub connect: Option<Connect>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Connect {
    pub start: String,
    pub poll: String,
}

impl Found {
    pub fn signs_in(&self) -> bool {
        self.connect.is_some()
    }
}

/// Who the caller is on the host (AccessService/WhoAmI).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Who {
    pub name: String,
    pub email: String,
    /// The caller's own first, then each team.
    pub scopes: Vec<Scope>,
}

/// An owner whose flows the caller may open.
#[derive(Clone, Debug, PartialEq)]
pub struct Scope {
    /// What goes in the API's `{scope}`: "user:<id>", "team:<id>".
    pub scope: String,
    /// "You", or the team's name.
    pub title: String,
    /// An owner: may retry and reset. Members read and answer.
    pub can_change: bool,
}

/// Whether the caller may retry and reset in `scope`: as WhoAmI says for it; `me` is the caller's own (the first).
/// A scope WhoAmI doesn't list: no, and the host will say why.
pub fn can_change(scopes: &[Scope], scope: &str) -> bool {
    match scopes.iter().find(|s| s.scope == scope) {
        Some(s) => s.can_change,
        None if scope == "me" => scopes.first().is_none_or(|s| s.can_change),
        None => false,
    }
}

/// A call that didn't work, as the app tells it (docs/hosts.md, section 5).
#[derive(Clone, Debug, PartialEq)]
pub enum Fault {
    /// not_found, or a 404 with no body: no access, or the key was revoked (a host says no more than that).
    NoAccess(String),
    /// permission_denied: its message, as the host words it ("only the team's owners…").
    Denied(String),
    /// unauthenticated or a 401: sign in again.
    SignIn,
    /// resource_exhausted or a 429: wait this many seconds before calling again.
    Busy(u64),
    /// Anything else: no answer, or one this app doesn't know.
    Other(String),
}

impl fmt::Display for Fault {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Fault::NoAccess(m) if !m.is_empty() => write!(f, "{m}"),
            Fault::NoAccess(_) => write!(f, "no access, or the key was revoked"),
            Fault::Denied(m) if !m.is_empty() => write!(f, "{m}"),
            Fault::Denied(_) => write!(f, "only the owners may do that"),
            Fault::SignIn => write!(f, "the host didn't take the key: sign in again"),
            Fault::Busy(s) => write!(f, "the host is busy: trying again in {s}s"),
            Fault::Other(m) => write!(f, "{m}"),
        }
    }
}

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

/// Read the /.well-known/buffaflow of the host at `host`: refuse a newer contract, an API that isn't https (or this
/// machine), and, when the host signs people in, an API or a sign-in on another origin (the key goes only to the host
/// it was made for, and comes only from it). Fill in the scope.
pub fn found(doc: &Value, host: &str, scope: &str) -> Result<Found, String> {
    let contract = doc.get("contract").and_then(Value::as_u64).ok_or("the host's /.well-known/buffaflow has no contract")?;
    if contract > CONTRACT {
        return Err(format!("this host needs a newer app (its contract is {contract}; this app speaks {CONTRACT})"));
    }
    let api = doc.get("api").and_then(Value::as_str).filter(|a| !a.is_empty()).ok_or("the host's /.well-known/buffaflow has no api")?;
    allowed(api).map_err(|e| format!("the host's api: {e}"))?;
    let origin = origin(host)?;
    let connect = match doc.get("connect").filter(|c| !c.is_null()) {
        None => None,
        Some(c) => {
            let url = |name: &str| -> Result<String, String> {
                let u = c.get(name).and_then(Value::as_str).filter(|u| !u.is_empty()).ok_or(format!("the host's connect has no {name}"))?;
                allowed(u).map_err(|e| format!("the host's connect {name}: {e}"))?;
                Ok(u.to_string())
            };
            Some(Connect { start: url("start")?, poll: url("poll")? })
        }
    };
    if let Some(c) = &connect {
        for (what, url) in [("api", api), ("connect start", &c.start), ("connect poll", &c.poll)] {
            if crate::remote::origin(url)? != origin {
                return Err(format!("the host's {what} {url} is on another site than {origin}: the key goes only to the host it was made for"));
            }
        }
    }
    let template = api.trim_end_matches('/').to_string();
    Ok(Found { name: doc.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).unwrap_or("Host").to_string(), origin, api: template.replace("{scope}", &encode(scope)), template, connect })
}

/// A connect code, as `connect.start` gives it (section 2).
#[derive(Clone, Debug, PartialEq)]
pub struct Code {
    pub code: String,
    pub digits: String,
    /// The page where the person confirms it, in their browser.
    pub url: String,
    pub poll_token: String,
}

/// Read `connect.start`'s answer: its page must be https (or this machine), as it opens in the browser.
pub fn code_from(status: u16, body: &str) -> Result<Code, String> {
    if !(200..300).contains(&status) {
        return Err(format!("the host didn't start a sign-in: {}", fault(status, body, None)));
    }
    let m = parse_js(body).map_err(|_| "the host's sign-in answer isn't JSON".to_string())?;
    let text = |name: &str| m.get(name).and_then(Value::as_str).filter(|v| !v.is_empty()).map(String::from).ok_or(format!("the host's sign-in answer has no {name}"));
    let code = Code { code: text("code")?, digits: text("digits")?, url: text("url")?, poll_token: text("poll_token")? };
    allowed(&code.url).map_err(|e| format!("the host's sign-in page: {e}"))?;
    Ok(code)
}

/// Where a connect code stands, from `connect.poll`'s answer.
#[derive(Clone, Debug, PartialEq)]
pub enum Poll {
    /// Not confirmed yet, or no answer this time: ask again.
    Pending,
    /// Confirmed: the key.
    Approved(String),
    /// Expired, turned down, or a code the host doesn't know: why, for the sheet. A new code starts again.
    Ended(String),
}

/// 204 pending, 200 approved with the key (once), 410 expired or denied, 401 a poll token the host doesn't take.
/// A busy or broken host (429, 5xx) is asked again.
pub fn verdict(status: u16, body: &str) -> Poll {
    let m = parse_js(body).ok().filter(Value::is_object);
    let state = m.as_ref().and_then(|m| m.get("state")).and_then(Value::as_str).unwrap_or("");
    match status {
        204 => Poll::Pending,
        200 => match m.as_ref().and_then(|m| m.get("key")).and_then(Value::as_str).filter(|k| !k.is_empty()) {
            Some(key) if state == "approved" => Poll::Approved(key.to_string()),
            _ => Poll::Ended("the host said yes but sent no key: get a new code".into()),
        },
        410 if state == "denied" => Poll::Ended("Turned down in the browser.".into()),
        410 => Poll::Ended("The code expired before it was confirmed.".into()),
        401 => Poll::Ended("The host no longer knows this code.".into()),
        429 | 500..=599 => Poll::Pending,
        _ => Poll::Ended(format!("the host answered {status} to the sign-in")),
    }
}

/// The host's name as it's typed, for "Finding spacesheep.dev…".
pub fn host_name(url: &str) -> String {
    origin(url).map(|o| o.split_once("://").map_or(o.clone(), |(_, a)| a.to_string())).unwrap_or_else(|_| url.to_string())
}

/// A call's answer that isn't a 200, as a Fault: the Connect error's code first, then the HTTP status.
pub fn fault(status: u16, body: &str, retry_after: Option<&str>) -> Fault {
    let err = parse_js(body).ok().filter(Value::is_object);
    let code = err.as_ref().and_then(|e| e.get("code")).and_then(Value::as_str).unwrap_or("");
    let message = err.as_ref().and_then(|e| e.get("message")).and_then(Value::as_str).unwrap_or("").to_string();
    match (code, status) {
        ("unauthenticated", _) | ("", 401) => Fault::SignIn,
        ("resource_exhausted", _) | ("", 429) => Fault::Busy(retry_after.and_then(|s| s.trim().parse().ok()).unwrap_or(BUSY_SECS).max(1)),
        ("not_found", _) | ("", 404) => Fault::NoAccess(message),
        ("permission_denied", _) | ("", 403) => Fault::Denied(message),
        ("", _) => Fault::Other(format!("the host answered {status}{}", if body.trim().is_empty() { String::new() } else { format!(": {}", body.chars().take(200).collect::<String>()) })),
        (code, _) => Fault::Other(if message.is_empty() { code.to_string() } else { format!("{code}: {message}") }),
    }
}

/// The calls this app makes, as Connect JSON requests (docs/hosts.md, section 4): (service, method, body). Picking a
/// scope and asking for a new sign-in code make none.
pub fn request(ask: &Ask) -> Vec<(&'static str, &'static str, Value)> {
    match ask {
        Ask::Scope(_) | Ask::SignIn => vec![],
        Ask::ListRuns => vec![("EngineService", "ListRuns", json!({ "limit": RUNS }))],
        Ask::Load { run, .. } => vec![("EngineService", "GetRun", json!({ "run": run }))],
        Ask::Retry { run, step } => vec![("EngineService", "RetryStep", json!({ "run": run, "step": step }))],
        Ask::Reset { run, node } => vec![("EngineService", "ResetToNode", json!({ "run": run, "node": node }))],
        Ask::Answer { run, id, payload } => vec![("EngineService", "SendSignal", json!({ "run": run, "signal": { "id": id, "name": "answer", "payload": payload } }))],
    }
}

/// A ListRunsResponse as the engine's rows.
pub fn runs_from(m: &Value) -> Result<Vec<RunIndexRow>, String> {
    let rows = m.get("runs").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    rows.iter().map(|r| from_value(wire::index_row_from(r).map_err(|e| e.to_string())?).map_err(|e| e.to_string())).collect()
}
/// A GetRunResponse as the engine's view.
pub fn view_from(m: &Value) -> Result<RunView, String> {
    let run = m.get("run").ok_or("GetRun: no run in the answer")?;
    from_value(wire::run_view_from(run).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}
/// A run's journal up to `last_seq`, page by page: `page(after)` gives the entries after `after`. It stops at an
/// empty page, and at one whose last `seq` isn't past `after`, so a host that sends the same page again can't hold
/// the engine thread forever.
pub fn journal(last_seq: u64, mut page: impl FnMut(u64) -> Result<Vec<Value>, String>) -> Result<Vec<Value>, String> {
    let mut journal: Vec<Value> = Vec::new();
    let mut after = 0;
    while after < last_seq {
        let entries = page(after)?;
        let Some(last) = entries.last().and_then(|v| v.get("seq")).and_then(Value::as_u64).filter(|&l| l > after) else { break };
        journal.extend(entries);
        after = last;
    }
    Ok(journal)
}

/// A ListRunEventsResponse's entries as the journal's lines.
pub fn events_from(m: &Value) -> Result<Vec<Value>, String> {
    m.get("events").and_then(Value::as_array).map_or(&[][..], Vec::as_slice).iter().map(|e| wire::entry_from(e).map_err(|e| e.to_string())).collect()
}

/// How to open a host: what main.rs (or a test) gives the engine thread.
pub struct Hosted {
    pub url: String,
    /// BFDESK_KEY: when given, it's the key, and nothing is kept or forgotten in the Keychain.
    pub key: Option<String>,
    pub scope: String,
    pub keys: Arc<dyn Keys>,
    /// "Buffaflow on James's MacBook", as the host names the key.
    pub device: String,
    /// How often to ask whether a code is confirmed: 2 s (section 2).
    pub every: Duration,
}

pub struct Remote {
    pub found: Found,
    pub who: Who,
    pub scope: String,
    key: Option<String>,
    /// The key came from the Keychain (or a sign-in), so the host refusing it forgets it and signs in again.
    kept: bool,
    /// The host refused a kept key: sign in again before the next ask.
    signed_out: bool,
    agent: ureq::Agent,
    /// A busy host: no call before then.
    quiet_until: Option<Instant>,
}

impl Remote {
    /// Find the host at `url` (its /.well-known/buffaflow). No key yet.
    pub fn find(url: &str, scope: &str) -> Result<Remote, String> {
        allowed(url)?;
        let agent: ureq::Agent =
            ureq::Agent::config_builder().http_status_as_error(false).max_redirects(0).timeout_global(Some(Duration::from_secs(30))).user_agent("buffaflow-desktop").build().into();
        let doc_url = format!("{}/.well-known/buffaflow", origin(url)?);
        let mut res = agent.get(&doc_url).call().map_err(|e| format!("can't reach {doc_url}: {e}"))?;
        let status = res.status().as_u16();
        let body = res.body_mut().read_to_string().map_err(|e| format!("{doc_url}: {e}"))?;
        if status != 200 {
            return Err(format!("{doc_url} answered {status}: is it a Buffaflow host?"));
        }
        let found = found(&parse_js(&body).map_err(|_| format!("{doc_url} isn't JSON"))?, url, scope)?;
        Ok(Remote { found, who: Who::default(), scope: scope.to_string(), key: None, kept: false, signed_out: false, agent, quiet_until: None })
    }

    /// Ask who the key is here (AccessService/WhoAmI).
    pub fn who_am_i(&mut self) -> Result<(), Fault> {
        let me = self.call("AccessService", "WhoAmI", &json!({}))?;
        self.who = Who {
            name: me.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
            email: me.get("email").and_then(Value::as_str).unwrap_or("").to_string(),
            scopes: me
                .get("scopes")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|s| Scope {
                    scope: wire::text(s, "scope").to_string(),
                    title: wire::text(s, "title").to_string(),
                    can_change: wire::field(s, "canChange").and_then(Value::as_bool).unwrap_or(false),
                })
                .collect(),
        };
        Ok(())
    }

    /// Open another owner's flows: the next calls go to the API with this scope.
    pub fn set_scope(&mut self, scope: String) {
        self.found.api = self.found.template.replace("{scope}", &encode(&scope));
        self.scope = scope;
    }

    /// What the window shows once it's open: the place, the scopes, and whether the caller may change runs here.
    pub fn ready(&self) -> Ready {
        Ready { place: self.label(), scopes: self.who.scopes.clone(), scope: self.scope.clone(), can_change: can_change(&self.who.scopes, &self.scope) }
    }

    /// Start a connect code at the host's `connect.start`.
    fn start_code(&self, device: &str) -> Result<Code, String> {
        let start = &self.found.connect.as_ref().ok_or("this host doesn't sign people in")?.start;
        let body = json!({ "app": "buffaflow", "device": device, "version": env!("CARGO_PKG_VERSION") });
        let mut res = self.agent.post(start).header("content-type", "application/json").send(to_json(&body)).map_err(|e| format!("can't reach {}: {e}", self.found.name))?;
        let status = res.status().as_u16();
        let text = res.body_mut().read_to_string().map_err(|e| format!("{start}: {e}"))?;
        code_from(status, &text)
    }

    /// Ask the host's `connect.poll` where a code stands. No answer: ask again.
    fn poll(&self, code: &Code) -> Poll {
        let Some(c) = &self.found.connect else { return Poll::Ended("this host doesn't sign people in".into()) };
        let url = format!("{}?code={}", c.poll, encode(&code.code));
        match self.agent.get(&url).header("authorization", &format!("Bearer {}", code.poll_token)).call() {
            Ok(mut res) => {
                let status = res.status().as_u16();
                let text = res.body_mut().read_to_string().unwrap_or_default();
                verdict(status, &text)
            }
            Err(_) => Poll::Pending,
        }
    }

    /// For the status bar: "Spacesheep · James".
    pub fn label(&self) -> String {
        let who = Some(&self.who.name).filter(|n| !n.is_empty()).or(Some(&self.who.email).filter(|e| !e.is_empty()));
        match who {
            Some(w) if *w != self.found.name => format!("{} · {w}", self.found.name),
            _ => self.found.name.clone(),
        }
    }

    /// One unary call: POST {api}/buffaflow.v1.<service>/<method>, JSON both ways.
    fn call(&mut self, service: &str, method: &str, body: &Value) -> Result<Value, Fault> {
        if let Some(left) = self.quiet_until.map(|t| t.saturating_duration_since(Instant::now())).filter(|d| !d.is_zero()) {
            return Err(Fault::Busy(left.as_secs().max(1)));
        }
        let url = format!("{}/buffaflow.v1.{service}/{method}", self.found.api);
        let mut req = self.agent.post(&url).header("content-type", "application/json").header("connect-protocol-version", "1");
        if let Some(key) = &self.key {
            req = req.header("authorization", &format!("Bearer {key}"));
        }
        let mut res = req.send(to_json(body)).map_err(|e| Fault::Other(format!("can't reach {}: {e}", self.found.name)))?;
        let status = res.status().as_u16();
        let retry_after = res.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(String::from);
        let text = res.body_mut().with_config().limit(256 * 1024 * 1024).read_to_string().map_err(|e| Fault::Other(format!("{method}: {e}")))?;
        if status == 200 {
            return parse_js(&text).map_err(|_| Fault::Other(format!("{method}: the answer isn't JSON")));
        }
        let f = fault(status, &text, retry_after.as_deref());
        match f {
            Fault::Busy(s) => self.quiet_until = Some(Instant::now() + Duration::from_secs(s)),
            Fault::SignIn if self.kept => self.signed_out = true,
            _ => {}
        }
        Err(f)
    }

    pub fn answer(&mut self, ask: Ask) -> Result<Answer, String> {
        let e = |f: Fault| f.to_string();
        let [(service, method, body)] = <[_; 1]>::try_from(request(&ask)).map_err(|_| "one call per ask".to_string())?;
        let got = self.call(service, method, &body).map_err(e)?;
        match ask {
            Ask::ListRuns => Ok(Answer::Runs(runs_from(&got)?)),
            Ask::Load { run, seen } => {
                let view = view_from(&got)?;
                if seen > 0 && view.last_seq == seen {
                    return Ok(Answer::Unchanged);
                }
                // The journal, page by page, up to the entry the view was read at.
                let journal = journal(view.last_seq, |after| events_from(&self.call("EngineService", "ListRunEvents", &json!({ "run": run, "afterSeq": after, "limit": EVENTS_PAGE })).map_err(e)?))?;
                Ok(Answer::Run(Box::new((view, journal))))
            }
            Ask::Retry { .. } | Ask::Reset { .. } | Ask::Answer { .. } | Ask::Scope(_) | Ask::SignIn => Ok(Answer::Done),
        }
    }
}

/// The engine thread for a host: find it, sign in when it asks (the sheet), then answer the window's asks until it's
/// gone. A kept key the host refuses is forgotten, and the sheet comes back.
pub fn run(h: Hosted, rx: Receiver<(Ask, Sender<Answer>)>, phase: Shared) {
    set(&phase, Phase::Finding(host_name(&h.url)));
    let mut remote = match Remote::find(&h.url, &h.scope) {
        Ok(r) => r,
        Err(e) => return set(&phase, Phase::Failed(e)),
    };
    if remote.found.signs_in() {
        match h.key.clone().filter(|k| !k.is_empty()) {
            Some(key) => remote.key = Some(key),
            None => {
                remote.key = h.keys.get(&remote.found.origin);
                remote.kept = true;
            }
        }
    }
    if !signed_in(&mut remote, &h, &rx, &phase) {
        return;
    }
    while let Ok((ask, reply)) = rx.recv() {
        let answered = match ask {
            Ask::Scope(scope) => {
                remote.set_scope(scope);
                set(&phase, Phase::Ready(remote.ready()));
                Ok(Answer::Done)
            }
            ask => remote.answer(ask),
        };
        let _ = reply.send(answered.unwrap_or_else(Answer::Failed));
        if remote.signed_out && !signed_in(&mut remote, &h, &rx, &phase) {
            return;
        }
    }
}

/// Sign in (when the host asks and there's no key) until WhoAmI takes the key; then the window is ready. False: the
/// window is gone, or the host can't be used (the phase says why).
fn signed_in(remote: &mut Remote, h: &Hosted, rx: &Receiver<(Ask, Sender<Answer>)>, phase: &Shared) -> bool {
    loop {
        if remote.signed_out {
            h.keys.delete(&remote.found.origin);
            remote.key = None;
            remote.signed_out = false;
        }
        if remote.found.signs_in() && remote.key.is_none() {
            let Some(key) = sign_in(remote, h, rx, phase) else { return false };
            // Not kept (no Keychain to hand): it still works until the app quits.
            let _ = h.keys.set(&remote.found.origin, &key);
            remote.key = Some(key);
            remote.kept = true;
        }
        match remote.who_am_i() {
            Ok(()) => {
                set(phase, Phase::Ready(remote.ready()));
                return true;
            }
            Err(_) if remote.signed_out => continue,
            Err(f) => {
                set(phase, Phase::Failed(f.to_string()));
                return false;
            }
        }
    }
}

/// A connect code: the sheet shows its digits and the window opens its page; ask every `h.every` until the person
/// confirms. A code that ends (expired, turned down) waits for "Get a new code" (Ask::SignIn). None: the window is gone.
fn sign_in(remote: &Remote, h: &Hosted, rx: &Receiver<(Ask, Sender<Answer>)>, phase: &Shared) -> Option<String> {
    let sheet = |code: Option<&Code>, ended: Option<String>| {
        Phase::SignIn(Sheet { host: remote.found.name.clone(), digits: code.map(|c| c.digits.clone()).unwrap_or_default(), url: code.map(|c| c.url.clone()).unwrap_or_default(), ended })
    };
    loop {
        let code = match remote.start_code(&h.device) {
            Ok(code) => code,
            Err(e) => {
                set(phase, sheet(None, Some(e)));
                new_code(rx)?;
                continue;
            }
        };
        set(phase, sheet(Some(&code), None));
        let ended = loop {
            let by = Instant::now() + h.every;
            loop {
                let left = by.saturating_duration_since(Instant::now());
                match rx.recv_timeout(left) {
                    // Nothing can be answered until the host knows who's asking.
                    Ok((ask, reply)) => {
                        let _ = reply.send(if matches!(ask, Ask::SignIn) { Answer::Done } else { Answer::Failed("sign in first".into()) });
                    }
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => return None,
                }
            }
            match remote.poll(&code) {
                Poll::Pending => continue,
                Poll::Approved(key) => return Some(key),
                Poll::Ended(why) => break why,
            }
        };
        set(phase, sheet(Some(&code), Some(ended)));
        new_code(rx)?;
    }
}

/// Wait for the window's "Get a new code". None: the window is gone.
fn new_code(rx: &Receiver<(Ask, Sender<Answer>)>) -> Option<()> {
    for (ask, reply) in rx {
        if matches!(ask, Ask::SignIn) {
            let _ = reply.send(Answer::Done);
            return Some(());
        }
        let _ = reply.send(Answer::Failed("sign in first".into()));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn https_or_this_machine_only() {
        for ok in ["https://spacesheep.dev", "https://spacesheep.dev/api/flow/{scope}", "http://127.0.0.1:7420", "http://localhost:61234/", "http://[::1]:7420", "HTTP://LOCALHOST"] {
            assert_eq!(allowed(ok), Ok(()), "{ok}");
        }
        for no in ["http://spacesheep.dev", "http://192.168.1.4:7420", "http://localhost.evil.example", "http://127.0.0.1.nip.io", "ftp://localhost", "spacesheep.dev", "https://"] {
            assert!(allowed(no).is_err(), "{no}");
        }
        assert_eq!(origin("https://SpaceSheep.dev/api/flow/me?x=1").unwrap(), "https://spacesheep.dev");
        assert!(origin("https://user:pw@spacesheep.dev").is_err());
    }

    #[test]
    fn reads_a_hosts_well_known() {
        let spacesheep = json!({ "contract": 1, "name": "Spacesheep", "api": "https://spacesheep.dev/api/flow/{scope}", "connect": { "start": "https://spacesheep.dev/api/gui/connect", "poll": "https://spacesheep.dev/api/gui/connect/poll" } });
        let connect = Connect { start: "https://spacesheep.dev/api/gui/connect".into(), poll: "https://spacesheep.dev/api/gui/connect/poll".into() };
        assert_eq!(
            found(&spacesheep, "https://spacesheep.dev", "me").unwrap(),
            Found {
                name: "Spacesheep".into(),
                origin: "https://spacesheep.dev".into(),
                template: "https://spacesheep.dev/api/flow/{scope}".into(),
                api: "https://spacesheep.dev/api/flow/me".into(),
                connect: Some(connect)
            }
        );
        assert_eq!(found(&spacesheep, "https://spacesheep.dev", "team:org_1").unwrap().api, "https://spacesheep.dev/api/flow/team%3Aorg_1");
        // buffaflow dev: no sign-in, no scope in its API.
        let dev = json!({ "contract": 1, "name": "This Mac", "api": "http://127.0.0.1:7420" });
        assert_eq!(
            found(&dev, "http://127.0.0.1:7420", "user:x").unwrap(),
            Found { name: "This Mac".into(), origin: "http://127.0.0.1:7420".into(), template: "http://127.0.0.1:7420".into(), api: "http://127.0.0.1:7420".into(), connect: None }
        );
        // A newer contract, an API in the clear, none at all.
        assert_eq!(found(&json!({ "contract": 2, "api": "https://a.dev" }), "https://a.dev", "me").unwrap_err(), "this host needs a newer app (its contract is 2; this app speaks 1)");
        assert!(found(&json!({ "contract": 1, "api": "http://flows.example.com" }), "https://a.dev", "me").unwrap_err().contains("not https"));
        assert!(found(&json!({ "contract": 1 }), "https://a.dev", "me").is_err());
        assert!(found(&json!({ "api": "https://a.dev" }), "https://a.dev", "me").is_err());
    }

    /// The key goes only to the host it was made for: a host that signs people in can't point its api at another site.
    #[test]
    fn a_hosts_key_stays_on_its_own_site() {
        let connect = json!({ "start": "https://spacesheep.dev/api/gui/connect", "poll": "https://spacesheep.dev/api/gui/connect/poll" });
        let elsewhere = json!({ "contract": 1, "name": "Spacesheep", "api": "https://flows.example.com/{scope}", "connect": connect });
        assert_eq!(
            found(&elsewhere, "https://spacesheep.dev", "me").unwrap_err(),
            "the host's api https://flows.example.com/{scope} is on another site than https://spacesheep.dev: the key goes only to the host it was made for"
        );
        // Another port or scheme is another site too; case and path don't matter.
        let port = json!({ "contract": 1, "api": "https://spacesheep.dev:8443/api/flow/{scope}", "connect": connect });
        assert!(found(&port, "https://spacesheep.dev", "me").is_err());
        let ok = json!({ "contract": 1, "api": "https://SpaceSheep.dev/api/flow/{scope}", "connect": connect });
        assert_eq!(found(&ok, "https://spacesheep.dev/some/page", "me").unwrap().api, "https://SpaceSheep.dev/api/flow/me");
        // The sign-in too: the key comes only from the host, and its poll token goes only there.
        let poll_elsewhere =
            json!({ "contract": 1, "api": "https://spacesheep.dev/api/flow/{scope}", "connect": { "start": "https://spacesheep.dev/api/gui/connect", "poll": "https://evil.example/poll" } });
        assert!(found(&poll_elsewhere, "https://spacesheep.dev", "me").unwrap_err().contains("connect poll https://evil.example/poll is on another site"));
        let start_in_clear =
            json!({ "contract": 1, "api": "https://spacesheep.dev/api/flow/{scope}", "connect": { "start": "http://spacesheep.dev/api/gui/connect", "poll": "https://spacesheep.dev/poll" } });
        assert!(found(&start_in_clear, "https://spacesheep.dev", "me").unwrap_err().contains("not https"));
        assert!(found(&json!({ "contract": 1, "api": "https://spacesheep.dev/x", "connect": {} }), "https://spacesheep.dev", "me").unwrap_err().contains("no start"));
        // No sign-in, no key: the api may be anywhere https (or this machine).
        assert!(found(&json!({ "contract": 1, "api": "https://flows.example.com" }), "https://spacesheep.dev", "me").is_ok());
    }

    /// A host that sends the same journal page again, or one that goes back, doesn't hold the engine thread.
    #[test]
    fn a_journal_page_that_doesnt_move_on_ends_the_read() {
        let entry = |seq: u64| json!({ "seq": seq, "type": "x" });
        let mut calls = 0;
        let same = journal(10, |_| {
            calls += 1;
            Ok(vec![entry(1), entry(2)])
        })
        .unwrap();
        assert_eq!((same.len(), calls), (2, 2));
        let mut calls = 0;
        let back = journal(10, |after| {
            calls += 1;
            Ok(if after == 0 { vec![entry(5)] } else { vec![entry(3)] })
        })
        .unwrap();
        assert_eq!((back.len(), calls), (1, 2));
        // A good host: pages until last_seq, each after the one before.
        let mut afters = vec![];
        let all = journal(5, |after| {
            afters.push(after);
            Ok((after + 1..=(after + 2).min(5)).map(entry).collect())
        })
        .unwrap();
        assert_eq!((all.len(), afters), (5, vec![0, 2, 4]));
        assert_eq!(journal(5, |_| Ok(vec![])).unwrap(), Vec::<Value>::new());
        assert_eq!(journal(5, |_| Err("boom".into())).unwrap_err(), "boom");
    }

    #[test]
    fn a_hosts_errors_as_the_app_says_them() {
        assert_eq!(fault(404, "", None).to_string(), "no access, or the key was revoked");
        assert_eq!(fault(404, r#"{"code":"not_found","message":"no run run_1"}"#, None), Fault::NoAccess("no run run_1".into()));
        assert_eq!(fault(403, r#"{"code":"permission_denied","message":"only the team's owners may retry"}"#, None).to_string(), "only the team's owners may retry");
        assert_eq!(fault(401, "", None), Fault::SignIn);
        assert_eq!(fault(401, r#"{"code":"unauthenticated","message":"x"}"#, None), Fault::SignIn);
        assert_eq!(fault(429, r#"{"code":"resource_exhausted","message":"slow down"}"#, Some("30")), Fault::Busy(30));
        assert_eq!(fault(429, "", None), Fault::Busy(BUSY_SECS));
        assert_eq!(fault(409, r#"{"code":"aborted","message":"run_1 is being driven by another process"}"#, None).to_string(), "aborted: run_1 is being driven by another process");
        assert_eq!(fault(502, "<html>bad gateway</html>", None).to_string(), "the host answered 502: <html>bad gateway</html>");
    }

    #[test]
    fn each_ask_is_one_of_the_contracts_calls() {
        let calls = |ask: Ask| request(&ask).into_iter().map(|(s, m, b)| format!("{s}/{m} {}", to_json(&b))).collect::<Vec<_>>();
        assert_eq!(calls(Ask::ListRuns), ["EngineService/ListRuns {\"limit\":200}"]);
        assert_eq!((calls(Ask::Scope("team:t1".into())).len(), calls(Ask::SignIn).len()), (0, 0));
        assert_eq!(calls(Ask::Load { run: "run_1".into(), seen: 4 }), ["EngineService/GetRun {\"run\":\"run_1\"}"]);
        assert_eq!(calls(Ask::Retry { run: "run_1".into(), step: "a[2].b".into() }), ["EngineService/RetryStep {\"run\":\"run_1\",\"step\":\"a[2].b\"}"]);
        assert_eq!(calls(Ask::Reset { run: "run_1".into(), node: "b".into() }), ["EngineService/ResetToNode {\"run\":\"run_1\",\"node\":\"b\"}"]);
        assert_eq!(
            calls(Ask::Answer { run: "run_1".into(), id: "desk_1".into(), payload: json!({ "step": "ask", "choice": "approve" }) }),
            ["EngineService/SendSignal {\"run\":\"run_1\",\"signal\":{\"id\":\"desk_1\",\"name\":\"answer\",\"payload\":{\"step\":\"ask\",\"choice\":\"approve\"}}}"]
        );
    }

    /// The answers' JSON as the engine's: a run list, a run, its journal.
    #[test]
    fn reads_the_answers() {
        let rows = runs_from(&json!({ "runs": [{ "run": "run_1", "scope": "me", "workflow": "approval", "status": "RUN_STATUS_WAITING", "startedAt": "2026-12-13T10:00:00Z", "updatedAt": "2026-12-13T10:00:01.500Z", "steps": 3, "waitingOn": "GRAPH_WAIT_ON_ANSWER" }] })).unwrap();
        assert_eq!((rows[0].status.as_str(), rows[0].waiting_on.as_deref(), rows[0].updated_at - rows[0].started_at, rows[0].steps), ("waiting", Some("answer"), 1500.0, 3));
        assert_eq!(runs_from(&json!({})).unwrap(), vec![]);
        let view = view_from(&json!({ "run": { "index": { "run": "run_1", "status": "RUN_STATUS_FAILED", "startedAt": "2026-12-13T10:00:00Z" }, "graph": { "nodes": [{ "id": "a", "type": "t" }] }, "steps": [{ "step": "a", "node": "a", "status": "STEP_STATUS_FAILED", "attempts": 2, "error": "boom" }], "lastSeq": 7 } })).unwrap();
        assert_eq!((view.index.status.as_str(), view.steps[0].status.as_str(), view.steps[0].error.as_deref(), view.last_seq), ("failed", "failed", Some("boom"), 7));
        let journal = events_from(&json!({ "events": [{ "seq": 2, "at": "2026-12-13T10:00:00Z", "stepFailed": { "step": "a", "attempt": 1, "message": "boom", "runFails": {} } }] })).unwrap();
        assert_eq!(to_json(&journal[0]), r#"{"seq":2,"at":1797156000000,"type":"step_failed","step":"a","attempt":1,"message":"boom","then":{"runFails":true}}"#);
    }

    /// Section 2's answers: 204 pending, 200 the key, 410 expired or turned down, 401 a code the host doesn't know.
    #[test]
    fn a_sign_in_codes_answers() {
        assert_eq!(verdict(204, ""), Poll::Pending);
        assert_eq!(verdict(200, r#"{"state":"approved","key":"ss_abc","email":"jo@x.dev"}"#), Poll::Approved("ss_abc".into()));
        assert!(matches!(verdict(200, r#"{"state":"approved"}"#), Poll::Ended(_)));
        assert_eq!(verdict(410, r#"{"state":"expired"}"#), Poll::Ended("The code expired before it was confirmed.".into()));
        assert_eq!(verdict(410, r#"{"state":"denied"}"#), Poll::Ended("Turned down in the browser.".into()));
        assert_eq!(verdict(401, r#"{"state":"unauthorized"}"#), Poll::Ended("The host no longer knows this code.".into()));
        // Busy or broken: ask again.
        assert_eq!((verdict(429, ""), verdict(503, "<html>")), (Poll::Pending, Poll::Pending));
        assert_eq!(verdict(400, ""), Poll::Ended("the host answered 400 to the sign-in".into()));

        let started = r#"{"code":"c_1","digits":"4821","url":"https://spacesheep.dev/gui/connect?code=c_1","poll_token":"pt_1","expires_at":"2026-12-13T12:00:00Z"}"#;
        assert_eq!(code_from(201, started).unwrap(), Code { code: "c_1".into(), digits: "4821".into(), url: "https://spacesheep.dev/gui/connect?code=c_1".into(), poll_token: "pt_1".into() });
        assert!(code_from(201, r#"{"code":"c","digits":"1","url":"javascript:alert(1)","poll_token":"p"}"#).unwrap_err().contains("sign-in page"));
        assert!(code_from(201, r#"{"code":"c","digits":"1","url":"https://a.dev"}"#).unwrap_err().contains("no poll_token"));
        assert_eq!(code_from(400, r#"{"code":"invalid_argument","message":"unknown app"}"#).unwrap_err(), "the host didn't start a sign-in: invalid_argument: unknown app");
        assert_eq!(host_name("https://SpaceSheep.dev/x"), "spacesheep.dev");
    }

    /// Retry and reset are an owner's: as WhoAmI says for the scope open, `me` being the caller's own (the first).
    #[test]
    fn who_may_change_runs() {
        let scopes = [Scope { scope: "user:u1".into(), title: "You".into(), can_change: true }, Scope { scope: "team:t1".into(), title: "Ops".into(), can_change: false }];
        assert!(can_change(&scopes, "me") && can_change(&scopes, "user:u1"));
        assert!(!can_change(&scopes, "team:t1") && !can_change(&scopes, "team:other"));
        assert!(can_change(&[], "me"));
    }
}
