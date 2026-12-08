//! The engine wired for one process: a runs file, the host at a URL, a real clock, and one loop that takes what
//! comes in (HTTP requests, host answers, due wakes) one at a time. The engine itself stays on this one thread.
use crate::host::{Answer, HttpHost};
use crate::http::{Reply, Request};
use crate::print::JournalPrinter;
use crate::sqlite::{self, SqliteStore, SqliteTimer};
use crate::util::{base64url_decode, now_ms, percent_decode, SystemClock, UlidIds};
use crate::wire::{self, field, number, text};
use buffaflow_core::*;
use buffaflow_core::json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::Duration;

pub enum Msg {
    Http(Request, Sender<Reply>),
    Answer(Answer),
}

/// An error with an HTTP status: {error: {code, message}}.
pub struct Fail {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}
impl From<Error> for Fail {
    fn from(e: Error) -> Fail {
        let status = match e.code() {
            "not_found" => 404,
            "invalid" => 400,
            "conflict" => 409,
            _ => 500,
        };
        Fail { status, code: e.code(), message: e.to_string() }
    }
}
fn fail(status: u16, code: &'static str, message: impl Into<String>) -> Fail {
    Fail { status, code, message: message.into() }
}
fn invalid(message: impl Into<String>) -> Fail {
    fail(400, "invalid", message)
}
type Answered<T> = std::result::Result<T, Fail>;

/// Open live views a run may have at once, as the TS server's.
const WATCHERS_PER_RUN_MAX: usize = 32;
const SIGNAL_MAX: usize = 1024 * 1024;
const CHANGE_MAX: usize = 64 * 1024;

#[derive(Clone, Copy, PartialEq)]
enum Wire {
    /// The /v1 routes: the contract's JSON, live views as Server-Sent Events.
    Json,
    /// Connect: the protos' JSON, streams in envelopes.
    Connect,
}
struct Watcher {
    to: Sender<Vec<u8>>,
    wire: Wire,
    gone: Arc<AtomicBool>,
    /// The run has ended and not been reset since.
    ended: bool,
}

/// Which runs' entries are printed as they are appended.
pub enum Printing {
    Nothing,
    Run(String),
    Every,
}

pub struct App {
    pub engine: Engine,
    pub store: SqliteStore,
    pub timer: Rc<SqliteTimer>,
    /// The runs this process drives (sqlite::Leases).
    pub leases: sqlite::Leases,
    /// `dev`: a run's lease is given back as soon as it has no host call out, so a command can take the run.
    lend: bool,
    pub host: Rc<HttpHost>,
    pub db: String,
    appended: Rc<RefCell<Vec<(String, Vec<Entry>)>>>,
    rx: Receiver<Msg>,
    pub tx: Sender<Msg>,
    watchers: HashMap<String, Vec<Watcher>>,
    printers: HashMap<String, JournalPrinter>,
    pub printing: Printing,
    pub color: bool,
    /// `dev` only: the folder of saved graphs, and the runs UI's built files.
    pub workflows: PathBuf,
    pub ui: Option<PathBuf>,
    /// Every type the host lists, and when it was asked.
    all_types: Option<(Vec<NodeTypeInfo>, f64)>,
}

fn envelope(flags: u8, body: &[u8]) -> Vec<u8> {
    let mut out = vec![flags];
    out.extend((body.len() as u32).to_be_bytes());
    out.extend(body);
    out
}
fn json_reply(status: u16, body: String) -> Reply {
    Reply::Full { status, headers: vec![("content-type".into(), "application/json".into())], body: body.into_bytes() }
}
/// Our codes as Connect's, and the HTTP status a unary Connect error has.
fn connect_code(f: &Fail) -> (&'static str, u16) {
    match f.status {
        400 => ("invalid_argument", 400),
        403 => ("permission_denied", 403),
        404 => ("not_found", 404),
        409 => ("aborted", 409),
        413 | 429 => ("resource_exhausted", 429),
        415 => ("invalid_argument", 415),
        501 => ("unimplemented", 501),
        _ => ("internal", 500),
    }
}
fn is_local(header: &str, origin: bool) -> bool {
    let host = if origin { header.split_once("://").map_or("", |h| h.1) } else { header };
    let host = host.split('/').next().unwrap_or("");
    let name = if host.starts_with('[') { host.split(']').next().map(|h| format!("{h}]")).unwrap_or_default() } else { host.split(':').next().unwrap_or("").to_string() };
    matches!(name.to_ascii_lowercase().as_str(), "localhost" | "127.0.0.1" | "[::1]")
}
fn whole(textual: Option<String>, name: &str, min: u64) -> Answered<Option<u64>> {
    let Some(t) = textual.filter(|t| !t.is_empty()) else { return Ok(None) };
    let n: u64 = t.trim().parse().map_err(|_| invalid(format!("{name}: must be a whole number")))?;
    if n < min {
        return Err(invalid(format!("{name}: must be at least {min}")));
    }
    Ok(Some(n))
}
fn body_object(bytes: &[u8], limit: usize) -> Answered<Value> {
    if bytes.len() > limit {
        return Err(fail(413, "too_large", format!("body: is over {limit} bytes")));
    }
    let textual = std::str::from_utf8(bytes).map_err(|_| invalid("body: must be JSON"))?;
    if textual.trim().is_empty() {
        return Ok(json!({}));
    }
    let v = parse_js(textual).map_err(|_| invalid("body: must be JSON"))?;
    if !v.is_object() {
        return Err(invalid("body: must be a JSON object"));
    }
    Ok(v)
}
fn name_of(v: Option<&Value>, what: &str) -> Answered<String> {
    match v {
        None => Err(invalid(format!("{what}: is required"))),
        Some(Value::String(s)) if !s.is_empty() => Ok(s.clone()),
        Some(_) => Err(invalid(format!("{what}: must be a string, and not empty"))),
    }
}

/// Is this a graph the engine can read: the right kind of value in every place it looks? The first wrong place is
/// named, as "graph.nodes[2].retry.maxAttempts: must be a number" (requests.ts's graphShape).
pub fn graph_shape(v: Option<&Value>, at: &str) -> Answered<()> {
    let g = v.ok_or_else(|| invalid(format!("{at}: is required")))?;
    let obj = |v: &Value, at: String| if v.is_object() { Ok(()) } else { Err(invalid(format!("{at}: must be an object"))) };
    let list = |v: &Value, at: String| v.as_array().cloned().ok_or_else(|| invalid(format!("{at}: must be a list")));
    let strs = |o: &Value, at: &str, need: &[&str], may: &[&str]| -> Answered<()> {
        for key in need.iter().chain(may) {
            match o.get(*key) {
                Some(Value::String(_)) => {}
                None if may.contains(key) => {}
                _ => return Err(invalid(format!("{at}.{key}: must be a string"))),
            }
        }
        Ok(())
    };
    let num = |o: &Value, at: &str, key: &str, need: bool| match o.get(key) {
        Some(Value::Number(_)) => Ok(()),
        None if !need => Ok(()),
        _ => Err(invalid(format!("{at}.{key}: must be a number"))),
    };
    obj(g, at.into())?;
    strs(g, at, &[], &["version"])?;
    for (i, node) in list(&g["nodes"], format!("{at}.nodes"))?.iter().enumerate() {
        let p = format!("{at}.nodes[{i}]");
        obj(node, p.clone())?;
        strs(node, &p, &["id", "type"], &["label", "timeout"])?;
        if let Some(values) = node.get("values") {
            obj(values, format!("{p}.values"))?;
        }
        if let Some(xy) = node.get("at") {
            obj(xy, format!("{p}.at"))?;
            num(xy, &format!("{p}.at"), "x", true)?;
            num(xy, &format!("{p}.at"), "y", true)?;
        }
        if let Some(r) = node.get("retry") {
            obj(r, format!("{p}.retry"))?;
            num(r, &format!("{p}.retry"), "maxAttempts", true)?;
            num(r, &format!("{p}.retry"), "backoff", false)?;
            strs(r, &format!("{p}.retry"), &[], &["initialInterval", "maxInterval"])?;
        }
    }
    for (i, w) in list(&g["wires"], format!("{at}.wires"))?.iter().enumerate() {
        let p = format!("{at}.wires[{i}]");
        obj(w, p.clone())?;
        for end in ["from", "to"] {
            obj(&w[end], format!("{p}.{end}"))?;
            strs(&w[end], &format!("{p}.{end}"), &["node", "port"], &[])?;
        }
        if w.get("side").is_some_and(|s| !s.is_boolean()) {
            return Err(invalid(format!("{p}.side: must be true or false")));
        }
    }
    if let Some(state) = g.get("state") {
        for (i, f) in list(state, format!("{at}.state"))?.iter().enumerate() {
            obj(f, format!("{at}.state[{i}]"))?;
            strs(f, &format!("{at}.state[{i}]"), &["name", "type"], &["scope"])?;
        }
    }
    Ok(())
}

fn valid_workflow_id(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty() && b.len() <= 64 && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit()) && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_' || *c == b'-')
}

/// A saved graph: `<id>.json` in the workflows folder, its display name a top-level "name" beside the graph's keys,
/// and when it was archived a top-level "archivedAt" (none: it isn't).
struct Saved {
    name: Option<String>,
    archived_at: Option<f64>,
    graph: Value,
    updated_at: f64,
}

impl App {
    /// `db`: a runs file, or ":memory:". `host`: the host's URL.
    pub fn open(db: &str, host: Option<String>) -> Result<App> {
        let conn = sqlite::open(db)?;
        let timer = Rc::new(SqliteTimer::new(conn.clone()));
        let (tx, rx) = channel();
        let answers = tx.clone();
        let host = Rc::new(HttpHost::new(host, move |a| _ = answers.send(Msg::Answer(a))));
        let appended: Rc<RefCell<Vec<(String, Vec<Entry>)>>> = Default::default();
        let sink = appended.clone();
        let deps = Deps { store: Box::new(SqliteStore(conn.clone())), timer: Box::new(timer.clone()), clock: Box::new(SystemClock), host: Box::new(host.clone()), ids: Box::new(UlidIds), limiter: None };
        let options = Options { on_append: Some(Box::new(move |run, entries| sink.borrow_mut().push((run.to_string(), entries.to_vec())))), ..Default::default() };
        Ok(App {
            engine: Engine::new(deps, options),
            leases: sqlite::Leases::new(conn.clone()),
            lend: false,
            store: SqliteStore(conn),
            timer,
            host,
            db: db.into(),
            appended,
            rx,
            tx,
            watchers: HashMap::new(),
            printers: HashMap::new(),
            printing: Printing::Nothing,
            color: false,
            workflows: PathBuf::from("workflows"),
            ui: None,
            all_types: None,
        })
    }

    /// Start a run and (when `follow`) print its entries as they are appended, its first ones too: the run's id is
    /// only known once it has started.
    pub fn start_printing(&mut self, req: StartRequest, follow: bool) -> Result<Started> {
        let started = self.engine.start(req)?;
        let _ = self.leases.take(&started.run);
        if follow {
            self.printing = Printing::Run(started.run.clone());
        }
        self.flush();
        Ok(started)
    }

    // ---------- the loop ----------

    /// What was appended since the last look: printed, and sent to the run's live views.
    fn flush(&mut self) {
        let batches: Vec<(String, Vec<Entry>)> = self.appended.borrow_mut().drain(..).collect();
        for (run, entries) in batches {
            let lines: Vec<String> = entries.iter().map(Entry::line).collect();
            let shown = match &self.printing {
                Printing::Nothing => false,
                Printing::Run(r) => *r == run,
                Printing::Every => true,
            };
            let watched = self.watchers.contains_key(&run);
            if !shown && !watched {
                continue;
            }
            let values: Vec<Value> = lines.iter().filter_map(|l| parse_js(l).ok()).collect();
            if shown {
                let prefix = if matches!(self.printing, Printing::Every) { format!("{}  ", &run[run.len().saturating_sub(6)..]) } else { String::new() };
                let color = self.color;
                let printer = self.printers.entry(run.clone()).or_insert_with(|| JournalPrinter::new(color));
                for v in &values {
                    if let Some(line) = printer.line(v) {
                        println!("{prefix}{line}");
                    }
                }
            }
            if let Some(list) = self.watchers.get_mut(&run) {
                list.retain_mut(|w| {
                    if w.gone.load(Ordering::Relaxed) {
                        return false;
                    }
                    for (line, v) in lines.iter().zip(&values) {
                        match v["type"].as_str() {
                            Some("run_ended") => w.ended = true,
                            Some("step_reset") => w.ended = false,
                            _ => {}
                        }
                        if w.to.send(watch_message(w.wire, line, v)).is_err() {
                            return false;
                        }
                    }
                    if w.ended {
                        let _ = w.to.send(watch_end(w.wire));
                    }
                    !w.ended
                });
                if list.is_empty() {
                    self.watchers.remove(&run);
                }
            }
        }
    }

    fn take(&mut self, msg: Msg) {
        match msg {
            Msg::Answer(a) => {
                if let Some(n) = self.host.out.borrow_mut().get_mut(&a.run) {
                    *n = n.saturating_sub(1);
                }
                // An answer for a run this process no longer drives (its lease ran out while it stood still, and
                // another process took the run) is dropped: that process has sent the step again.
                match self.own(&a.run) {
                    Ok(()) => {
                        if let Err(e) = self.engine.answer(&a.run, &a.step, a.run_seq, a.result) {
                            eprintln!("buffaflow: {}: {e}", a.run);
                        }
                    }
                    Err(e) => eprintln!("buffaflow: {}'s answer for {} dropped: {e}", a.step, a.run),
                }
            }
            Msg::Http(req, to) => {
                let reply = self.handle(req);
                let _ = to.send(reply);
            }
        }
        self.flush();
        self.lend_quiet();
    }

    /// Take the run's lease before changing it, or say who drives it.
    pub fn own(&mut self, run: &str) -> Result<()> {
        match self.leases.take(run)? {
            Ok(()) => Ok(()),
            Err(owner) => Err(Error::Conflict(format!("{run} is being driven by another process (pid {}): send this to it (buffaflow dev's API), or try again when the run is quiet", owner.split(':').next().unwrap_or("?")))),
        }
    }
    /// `dev`: give back the lease of every run with no host call out.
    fn lend_quiet(&mut self) {
        if !self.lend {
            return;
        }
        for run in self.leases.held() {
            if self.host.out.borrow().get(&run).copied().unwrap_or(0) == 0 {
                // Its index row, if one is still in memory, is in the file before another process may take the run.
                let _ = self.store.0.flush_index();
                self.leases.give_back(&run);
            }
        }
    }

    /// Wait up to `ms` for something to come in, and take it. Never longer than a lease may go without renewing.
    fn wait(&mut self, ms: f64) {
        self.leases.renew();
        let ms = ms.min(sqlite::LEASE_MS / 4.0);
        // Group commit: with more to do at once, the index rows in memory go in the next append's transaction;
        // with nothing waiting, they are written now (the TS store writes them when its tick ends).
        if let Ok(msg) = self.rx.try_recv() {
            return self.take(msg);
        }
        let _ = self.store.0.flush_index();
        match self.rx.recv_timeout(Duration::from_millis(ms.clamp(0.0, 3_600_000.0) as u64)) {
            Ok(msg) => self.take(msg),
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => {}
        }
    }

    /// False: another process drives the run, and the wake is its to take (it stays in the file if that one dies).
    fn wake(&mut self, run: &str, at: f64) -> bool {
        if !matches!(self.leases.take(run), Ok(Ok(()))) {
            return false;
        }
        if let Err(e) = self.engine.wake(run) {
            eprintln!("buffaflow: waking {run}: {e}");
        }
        // The engine set its next wake, or cleared it. One it left as it was has been delivered.
        let _ = self.timer.delivered(run, at.ceil());
        self.flush();
        self.lend_quiet();
        true
    }

    /// Carry the run on in this process until it ends, waits on something outside, or its next wake is further than
    /// `max_wait` ms away. The run as it stands then.
    pub fn settle(&mut self, run: &str, max_wait: f64) -> Result<RunView> {
        loop {
            self.flush();
            let out = self.host.out.borrow().get(run).copied().unwrap_or(0);
            let next = self.timer.next_at(run);
            let now = now_ms();
            if let Some(at) = next.filter(|at| *at <= now) {
                if !self.wake(run, at) {
                    self.wait(250.0); // another process has the run: look again shortly
                }
                continue;
            }
            if out == 0 {
                let view = self.engine.get_run(run)?.ok_or_else(|| Error::NotFound(format!("no run {run} here (runs file: {})", self.db)))?;
                if matches!(view.index.status.as_str(), "done" | "failed" | "cancelled") {
                    return Ok(view);
                }
                let Some(at) = next.filter(|at| at - now <= max_wait) else { return Ok(view) };
                if at - now >= 2000.0 {
                    eprintln!("… next wake at {}, in {}s (--wait 0 leaves it for dev)", crate::util::clock_time(at), ((at - now) / 1000.0).round());
                }
            }
            // A host call is out, or a wake is near: whichever comes first.
            self.wait(next.map_or(3_600_000.0, |at| at - now));
        }
    }

    /// Serve until the process is stopped: requests as they come, host answers, and every wake in the runs file
    /// when it is due (one set by another process too).
    pub fn serve(&mut self) -> ! {
        self.lend = true;
        // A run left running by a process that died has its step re-sent now, rather than at its attempt's deadline.
        let mut q = ListRunsQuery { status: Some(vec!["running".into()]), limit: Some(500.0), ..Default::default() };
        loop {
            let page = self.engine.list_runs(&q).unwrap_or_default();
            for row in &page.runs {
                self.wake(&row.run, -1.0);
            }
            q.cursor = page.cursor;
            if q.cursor.is_none() {
                break;
            }
        }
        loop {
            let now = now_ms();
            let (due, next) = self.timer.due(now).unwrap_or_default();
            let mut woke = false;
            for (run, at) in &due {
                woke |= self.wake(run, *at);
            }
            // Another process may set a wake this one can't hear about: the file is looked at four times a second.
            self.wait(if woke { 0.0 } else { next.map_or(250.0, |at| (at - now).clamp(0.0, 250.0)).max(if due.is_empty() { 0.0 } else { 250.0 }) });
        }
    }

    // ---------- HTTP ----------

    fn handle(&mut self, req: Request) -> Reply {
        let origin = req.header("origin").map(String::from);
        let mut cors = Vec::new();
        // A page on another site (or a name pointed at 127.0.0.1) must not reach a server that starts runs.
        let refused = if origin.as_deref().is_some_and(|o| !is_local(o, true)) {
            Some("origin: this server answers only pages on this machine")
        } else if req.header("host").is_some_and(|h| !is_local(h, false)) {
            Some("host: this server answers only to localhost")
        } else {
            None
        };
        if let Some(origin) = origin.filter(|_| refused.is_none()) {
            cors.push(("access-control-allow-origin".to_string(), origin));
            cors.push(("vary".to_string(), "origin".to_string()));
        }
        let connect = req.path.starts_with("/buffaflow.v1.");
        let streaming = req.header("content-type").is_some_and(|c| c.starts_with("application/connect+"));
        let answered = if let Some(why) = refused {
            Err(fail(403, "forbidden", why))
        } else if req.method == "OPTIONS" {
            cors.push(("access-control-allow-methods".into(), "GET, POST, PUT, OPTIONS".into()));
            cors.push(("access-control-allow-headers".into(), "content-type, connect-protocol-version, connect-timeout-ms, x-user-agent, traceparent, tracestate".into()));
            Ok(Reply::Full { status: 204, headers: vec![], body: vec![] })
        } else if connect {
            self.connect(&req)
        } else if req.path == "/v1" || req.path.starts_with("/v1/") {
            self.api(&req)
        } else if req.method != "GET" && req.method != "HEAD" {
            Err(fail(404, "not_found", format!("no {} {}", req.method, req.path)))
        } else {
            self.file(&req.path)
        };
        let mut reply = answered.unwrap_or_else(|f| {
            if f.status >= 500 {
                eprintln!("buffaflow: {} {}: {}", req.method, req.path, f.message);
            }
            if !connect {
                return json_reply(f.status, to_json(&json!({ "error": { "code": f.code, "message": f.message } })));
            }
            let (code, status) = connect_code(&f);
            // An internal error is ours, not the caller's: they get no internals (the log has them).
            let body = to_json(&json!({ "code": code, "message": if code == "internal" { "internal error" } else { f.message.as_str() } }));
            if streaming {
                let end = envelope(2, format!("{{\"error\":{body}}}").as_bytes());
                Reply::Full { status: 200, headers: vec![("content-type".into(), "application/connect+json".into())], body: end }
            } else {
                json_reply(status, body)
            }
        });
        match &mut reply {
            Reply::Full { headers, .. } | Reply::Stream { headers, .. } => headers.extend(cors),
        }
        reply
    }

    fn must_exist(&self, run: &str) -> Answered<()> {
        if self.store.last_seq(run)? == 0 {
            return Err(fail(404, "not_found", format!("no run {run}")));
        }
        Ok(())
    }

    /// A start's body (the contract's JSON), checked, as the engine's request. The host is asked for the graph's
    /// node types first, in one call.
    fn start(&mut self, body: &Value) -> Answered<Started> {
        let scope = match body.get("scope") {
            None => "local".to_string(),
            Some(Value::String(s)) if s.is_empty() => "local".to_string(),
            scope => name_of(scope, "scope")?,
        };
        graph_shape(body.get("graph"), "graph")?;
        let req = StartRequest {
            scope,
            workflow: body.get("workflow").map(|w| name_of(Some(w), "workflow")).transpose()?,
            graph: body["graph"].clone(),
            input: body.get("input").cloned(),
            start_key: body.get("startKey").filter(|k| !k.is_null()).map(|k| name_of(Some(k), "startKey")).transpose()?,
            actor: body.get("actor").cloned(),
            trace: None,
        };
        self.host.learn(&req.graph, Some(&req.scope), req.actor.as_ref());
        let started = self.engine.start(req)?;
        let _ = self.leases.take(&started.run);
        Ok(started)
    }
    fn signal(&mut self, run: &str, body: &Value) -> Answered<String> {
        let signal = Signal { id: name_of(body.get("id"), "id")?, name: name_of(body.get("name"), "name")?, payload: body.get("payload").cloned() };
        self.must_exist(run)?;
        let id = signal.id.clone();
        self.own(run)?;
        self.engine.signal(run, signal)?;
        Ok(id)
    }
    fn cancel(&mut self, run: &str, body: &Value) -> Answered<()> {
        let reason = match body.get("reason") {
            None => "cancelled",
            Some(Value::String(r)) if r.is_empty() => "cancelled",
            Some(Value::String(r)) => r.as_str(),
            Some(_) => return Err(invalid("reason: must be a string")),
        };
        self.must_exist(run)?;
        self.own(run)?;
        Ok(self.engine.cancel(run, reason)?)
    }

    /// One page of a run's journal, each line through `each`: at most `limit` entries (default and most: 5,000).
    fn events(&self, run: &str, after: u64, limit: Option<u64>, each: &mut dyn FnMut(&str) -> Result<()>) -> Answered<()> {
        self.must_exist(run)?;
        self.store.read_lines(run, after, (limit.unwrap_or(EVENTS_PAGE_MAX as u64) as usize).min(EVENTS_PAGE_MAX), each)?;
        Ok(())
    }

    /// A run's entries from `after` on, then each new one as it is appended, until the run has ended.
    fn watch(&mut self, run: &str, after: u64, wire: Wire) -> Answered<Reply> {
        self.must_exist(run)?;
        let open = self.watchers.get_mut(run).map_or(0, |list| {
            list.retain(|w| !w.gone.load(Ordering::Relaxed));
            list.len()
        });
        if open >= WATCHERS_PER_RUN_MAX {
            return Err(fail(429, "too_many_watchers", format!("run {run} has {WATCHERS_PER_RUN_MAX} live views open already; close one and try again")));
        }
        let (to, chunks) = channel();
        let gone = Arc::new(AtomicBool::new(false));
        let mut ended = false;
        if wire == Wire::Json {
            let _ = to.send(format!(": watching {run}\n\n").into_bytes());
        }
        let mut seq = after;
        loop {
            let mut got = 0;
            self.store.read_lines(run, seq, 500, &mut |line| {
                let v = parse_js(line)?;
                match v["type"].as_str() {
                    Some("run_ended") => ended = true,
                    Some("step_reset") => ended = false,
                    _ => {}
                }
                seq = v["seq"].as_u64().unwrap_or(seq + 1);
                got += 1;
                let _ = to.send(watch_message(wire, line, &v));
                Ok(())
            })?;
            if got == 0 {
                break;
            }
        }
        if ended {
            let _ = to.send(watch_end(wire));
        } else {
            self.watchers.entry(run.into()).or_default().push(Watcher { to, wire, gone: gone.clone(), ended });
        }
        let (kind, ping) = match wire {
            Wire::Json => ("text/event-stream", b": ping\n\n".to_vec()),
            Wire::Connect => ("application/connect+json", envelope(0, b"{}")),
        };
        Ok(Reply::Stream { headers: vec![("content-type".into(), kind.into()), ("cache-control".into(), "no-cache".into())], chunks, ping, gone })
    }

    // ---------- the /v1 routes (the contract's JSON) ----------

    fn api(&mut self, req: &Request) -> Answered<Reply> {
        let parts: Vec<String> = req.path["/v1".len()..].split('/').filter(|p| !p.is_empty()).map(|p| percent_decode(p, false)).collect();
        let parts: Vec<&str> = parts.iter().map(String::as_str).collect();
        let run = parts.get(1).copied().unwrap_or("");
        let ok = |v: Value| Ok(json_reply(200, to_json(&v)));
        match (req.method.as_str(), parts.as_slice()) {
            ("GET", ["runs"]) => {
                let mut q = ListRunsQuery { scope: req.param("scope"), workflow: req.param("workflow"), cursor: req.param("cursor"), ..Default::default() };
                if let Some(status) = req.param("status").filter(|s| !s.is_empty()) {
                    let list: Vec<String> = status.split(',').filter(|s| !s.is_empty()).map(String::from).collect();
                    if let Some(bad) = list.iter().find(|s| !["running", "waiting", "done", "failed", "cancelled"].contains(&s.as_str())) {
                        return Err(invalid(format!("status: {:?} isn't one of running, waiting, done, failed, cancelled", bad.chars().take(40).collect::<String>())));
                    }
                    q.status = Some(list);
                }
                q.before = whole(req.param("before"), "before", 0)?.map(|n| n as f64);
                q.limit = whole(req.param("limit"), "limit", 1)?.map(|n| n as f64);
                q.failed_first = matches!(req.param("failedFirst").as_deref(), Some("1" | "true"));
                // order=waiting and waitingOn=answer,event: what they may be is the engine's to say (check_list_query)
                q.order = req.param("order").filter(|s| !s.is_empty());
                q.waiting_on = req.param("waitingOn").filter(|s| !s.is_empty()).map(|s| s.split(',').filter(|s| !s.is_empty()).map(String::from).collect());
                Ok(json_reply(200, to_json(&self.engine.list_runs(&q)?)))
            }
            ("POST", ["runs"]) => {
                let started = self.start(&body_object(&req.body, crate::http::BODY_MAX)?)?;
                Ok(json_reply(200, to_json(&started)))
            }
            ("GET", ["runs", _]) => {
                let view = self.engine.get_run(run)?.ok_or_else(|| fail(404, "not_found", format!("no run {run}")))?;
                Ok(json_reply(200, to_json(&view)))
            }
            ("GET", ["runs", _, "events"]) => {
                let mut lines: Vec<String> = Vec::new();
                self.events(run, whole(req.param("after"), "after", 0)?.unwrap_or(0), whole(req.param("limit"), "limit", 1)?, &mut |line| Ok(lines.push(line.into())))?;
                Ok(json_reply(200, format!("{{\"events\":[{}]}}", lines.join(","))))
            }
            ("GET", ["runs", _, "payload", seq]) => {
                self.must_exist(run)?;
                let seq = whole(Some(seq.to_string()), "seq", 1)?.ok_or_else(|| invalid("seq: is required"))?;
                ok(self.engine.get_payload(run, seq)?)
            }
            ("GET", ["runs", _, "watch"]) => {
                // A reconnecting EventSource sends the last id it saw; one that isn't a number is ignored.
                let last = req.header("last-event-id").filter(|id| !id.is_empty() && id.len() <= 15 && id.bytes().all(|b| b.is_ascii_digit())).and_then(|id| id.parse().ok());
                let after = match last {
                    Some(n) => n,
                    None => whole(req.param("after"), "after", 0)?.unwrap_or(0),
                };
                self.watch(run, after, Wire::Json)
            }
            ("GET", ["runs", _, "journal"]) => {
                self.must_exist(run)?;
                let headers = vec![("content-type".into(), "application/x-ndjson".into()), ("content-disposition".into(), format!("attachment; filename=\"{}.jsonl\"", run.replace(['"', '\r', '\n'], "")))];
                Ok(Reply::Full { status: 200, headers, body: self.engine.export_journal(run)?.into_bytes() })
            }
            ("POST", ["runs", _, "signal"]) => {
                let id = self.signal(run, &body_object(&req.body, SIGNAL_MAX)?)?;
                ok(json!({ "ok": true, "id": id }))
            }
            ("POST", ["runs", _, "cancel"]) => {
                self.cancel(run, &body_object(&req.body, CHANGE_MAX)?)?;
                ok(json!({ "ok": true }))
            }
            ("POST", ["runs", _, "retry"]) => {
                let body = body_object(&req.body, CHANGE_MAX)?;
                let step = name_of(body.get("step"), "step")?;
                self.must_exist(run)?;
                self.own(run)?;
                self.engine.retry_step(run, &step, body.get("actor").cloned())?;
                ok(json!({ "ok": true }))
            }
            ("POST", ["runs", _, "reset"]) => {
                let body = body_object(&req.body, CHANGE_MAX)?;
                let node = name_of(body.get("node"), "node")?;
                self.must_exist(run)?;
                self.own(run)?;
                self.engine.reset_to_node(run, &node, body.get("actor").cloned())?;
                ok(json!({ "ok": true }))
            }
            ("GET", ["node-types"]) => ok(json!({ "types": self.node_types() })),
            ("GET", ["workflows"]) => {
                let archived = matches!(req.param("includeArchived").as_deref(), Some("1" | "true"));
                ok(json!({ "workflows": self.workflow_summaries(req.param("scope").as_deref(), archived)? }))
            }
            ("GET", ["workflows", id]) => {
                let w = self.read_workflow(id)?.ok_or_else(|| fail(404, "not_found", format!("no workflow {id}")))?;
                let mut out = json!({ "id": id });
                if let Some(name) = w.name {
                    out["name"] = name.into();
                }
                out["graph"] = w.graph;
                out["updatedAt"] = w.updated_at.into();
                if let Some(at) = w.archived_at {
                    out["archivedAt"] = at.into();
                }
                ok(out)
            }
            ("POST", ["workflows", id, "archive"]) => {
                let body = body_object(&req.body, crate::http::BODY_MAX)?;
                let archived = body.get("archived").and_then(Value::as_bool).ok_or_else(|| invalid("archived: must be true or false"))?;
                let mut out = json!({ "id": id });
                if let Some(at) = self.archive_workflow(id, archived)? {
                    out["archivedAt"] = at.into();
                }
                ok(out)
            }
            ("PUT", ["workflows", id]) => {
                let body = body_object(&req.body, crate::http::BODY_MAX)?;
                graph_shape(body.get("graph"), "graph")?;
                ok(self.save_workflow(id, &body["graph"], body.get("name"))?)
            }
            ("POST", ["graphs", "check"]) => {
                let body = body_object(&req.body, crate::http::BODY_MAX)?;
                graph_shape(body.get("graph"), "graph")?;
                ok(json!({ "problems": self.check(&body["graph"]) }))
            }
            ("GET", ["settings"]) => ok(json!({ "limits": {}, "telemetry": telemetry() })),
            _ => Err(fail(404, "not_found", format!("no route {} {}", req.method, req.path))),
        }
    }

    // ---------- Connect (the protos' JSON) ----------

    fn connect(&mut self, req: &Request) -> Answered<Reply> {
        let kind = req.header("content-type").unwrap_or("").split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        let m: Value = if req.method == "GET" {
            // Connect's GET for calls with no side effects: the message is in the query.
            if req.param("encoding").as_deref() != Some("json") {
                return Err(fail(415, "invalid", "encoding: this server speaks Connect with JSON only"));
            }
            let message = req.param("message").unwrap_or_default();
            let bytes = if req.param("base64").as_deref() == Some("1") { base64url_decode(&message).ok_or_else(|| invalid("message: isn't base64"))? } else { message.into_bytes() };
            body_object(&bytes, crate::http::BODY_MAX)?
        } else if req.method != "POST" {
            return Err(fail(404, "not_found", format!("no {} {}", req.method, req.path)));
        } else if kind == "application/json" {
            body_object(&req.body, crate::http::BODY_MAX)?
        } else if kind == "application/connect+json" {
            let b = &req.body;
            let len = b.get(1..5).map_or(0, |l| u32::from_be_bytes([l[0], l[1], l[2], l[3]]) as usize);
            body_object(b.get(5..5 + len).ok_or_else(|| invalid("body: isn't a Connect message"))?, crate::http::BODY_MAX)?
        } else {
            return Err(fail(415, "invalid", format!("content-type {kind:?}: this server speaks Connect with JSON only (application/json, application/connect+json)")));
        };
        let (service, method) = req.path["/buffaflow.v1.".len()..].split_once('/').unwrap_or(("", ""));
        let run = text(&m, "run");
        let ok = |v: Value| Ok(json_reply(200, to_json(&v)));
        let actor = |body: &mut Value| {
            if let Some(a) = field(&m, "actor") {
                body["actor"] = a.clone();
            }
        };
        match (service, method) {
            ("EngineService", "StartRun") => {
                if field(&m, "graph").is_none() {
                    return Err(invalid("graph: is required"));
                }
                let started = self.start(&wire::start_from(&m))?;
                ok(if started.existing { json!({ "run": started.run, "existing": true }) } else { json!({ "run": started.run }) })
            }
            ("EngineService", "SendSignal") => {
                if to_json(&m).len() > SIGNAL_MAX {
                    return Err(fail(413, "too_large", format!("body: is over {SIGNAL_MAX} bytes")));
                }
                self.signal(run, &wire::signal_from(field(&m, "signal")))?;
                ok(json!({}))
            }
            ("EngineService", "CancelRun") => {
                self.cancel(run, &json!({ "reason": text(&m, "reason") }))?;
                ok(json!({}))
            }
            ("EngineService", "WakeRun") => {
                self.must_exist(run)?;
                self.own(run)?;
                self.engine.wake(run)?;
                ok(json!({}))
            }
            ("EngineService", "RetryStep") => {
                let mut body = json!({ "step": text(&m, "step") });
                actor(&mut body);
                let step = name_of(body.get("step"), "step")?;
                self.must_exist(run)?;
                self.own(run)?;
                self.engine.retry_step(run, &step, body.get("actor").cloned())?;
                ok(json!({}))
            }
            ("EngineService", "ResetToNode") => {
                let mut body = json!({ "node": text(&m, "node") });
                actor(&mut body);
                let node = name_of(body.get("node"), "node")?;
                self.must_exist(run)?;
                self.own(run)?;
                self.engine.reset_to_node(run, &node, body.get("actor").cloned())?;
                ok(json!({}))
            }
            ("EngineService", "ListRuns") => {
                let q: ListRunsQuery = buffaflow_core::json::from_value(wire::list_runs_from(&m)?).map_err(|e| invalid(e.to_string()))?;
                let page = self.engine.list_runs(&q)?;
                let mut out = Obj::new();
                let rows = page.runs.iter().map(|r| wire::index_row_to(&buffaflow_core::json::to_value(r))).collect::<Result<Vec<_>>>()?;
                if !rows.is_empty() {
                    out.insert("runs".into(), rows.into());
                }
                if let Some(cursor) = page.cursor {
                    out.insert("cursor".into(), cursor.into());
                }
                ok(out.into())
            }
            ("EngineService", "GetRun") => {
                let view = self.engine.get_run(run)?.ok_or_else(|| fail(404, "not_found", format!("no run {run}")))?;
                ok(json!({ "run": wire::run_view_to(&buffaflow_core::json::to_value(&view))? }))
            }
            ("EngineService", "ListRunEvents") => {
                let mut events: Vec<String> = Vec::new();
                let limit = Some(number(&m, "limit") as u64).filter(|n| *n > 0);
                self.events(run, number(&m, "afterSeq") as u64, limit, &mut |line| Ok(events.push(to_json(&wire::entry_to(&parse_js(line)?)?))))?;
                Ok(json_reply(200, if events.is_empty() { "{}".into() } else { format!("{{\"events\":[{}]}}", events.join(",")) }))
            }
            ("EngineService", "GetPayload") => {
                let seq = number(&m, "seq") as u64;
                if seq == 0 {
                    return Err(invalid("seq: is required"));
                }
                self.must_exist(run)?;
                ok(json!({ "payload": self.engine.get_payload(run, seq)? }))
            }
            ("EngineService", "WatchRun") => self.watch(run, number(&m, "afterSeq") as u64, Wire::Connect),
            ("EngineService", "ExportJournal") => {
                self.must_exist(run)?;
                let journal = self.engine.export_journal(run)?;
                let lines: Vec<&str> = journal.split_inclusive('\n').collect();
                let mut body = Vec::new();
                for page in lines.chunks(2000) {
                    body.extend(envelope(0, to_json(&json!({ "lines": page.concat() })).as_bytes()));
                }
                body.extend(envelope(2, b"{}"));
                Ok(Reply::Full { status: 200, headers: vec![("content-type".into(), "application/connect+json".into())], body })
            }
            ("LibraryService", "ListAllNodeTypes") => {
                let types = self.node_types().iter().map(wire::node_type_to).collect::<Result<Vec<_>>>()?;
                ok(json!({ "types": types }))
            }
            ("LibraryService", "ListWorkflows") => {
                let scope = Some(text(&m, "scope")).filter(|s| !s.is_empty());
                let list: Vec<Value> = self
                    .workflow_summaries(scope, field(&m, "includeArchived").and_then(Value::as_bool).unwrap_or(false))?
                    .iter()
                    .map(|w| {
                        let mut o = json!({ "id": w["id"], "updatedAt": wire::time_to(w["updatedAt"].as_f64().unwrap_or(0.0)) });
                        for key in ["name", "nodes"] {
                            if w.get(key).is_some_and(|v| *v != json!(0)) {
                                o[key] = w[key].clone();
                            }
                        }
                        if let Some(at) = w.get("archivedAt").and_then(Value::as_f64) {
                            o["archivedAt"] = wire::time_to(at);
                        }
                        if let Some(last) = w.get("lastRun") {
                            o["lastRun"] = json!({ "run": last["run"], "status": format!("RUN_STATUS_{}", last["status"].as_str().unwrap_or("").to_uppercase()), "startedAt": wire::time_to(last["startedAt"].as_f64().unwrap_or(0.0)) });
                        }
                        o
                    })
                    .collect();
                ok(if list.is_empty() { json!({}) } else { json!({ "workflows": list }) })
            }
            ("LibraryService", "GetWorkflow") => {
                let id = text(&m, "id");
                let w = self.read_workflow(id)?.ok_or_else(|| fail(404, "not_found", format!("no workflow {id}")))?;
                let graph = wire::graph_to(&w.graph).map_err(|e| invalid(format!("workflows/{id}.json isn't a graph the protos can carry: {e}")))?;
                let mut out = json!({ "id": id, "graph": graph, "updatedAt": wire::time_to(w.updated_at) });
                if let Some(name) = w.name {
                    out["name"] = name.into();
                }
                if let Some(at) = w.archived_at {
                    out["archivedAt"] = wire::time_to(at);
                }
                ok(out)
            }
            ("LibraryService", "ArchiveWorkflow") => {
                let id = text(&m, "workflow");
                let archived = field(&m, "archived").and_then(Value::as_bool).unwrap_or(false);
                let mut out = json!({ "id": id });
                if let Some(at) = self.archive_workflow(id, archived)? {
                    out["archivedAt"] = wire::time_to(at);
                }
                ok(out)
            }
            ("LibraryService", "SaveWorkflow") => {
                let graph = wire::graph_from(field(&m, "graph").ok_or_else(|| invalid("graph: is required"))?);
                graph_shape(Some(&graph), "graph")?;
                let saved = self.save_workflow(text(&m, "id"), &graph, field(&m, "name"))?;
                let mut out = json!({ "id": saved["id"], "updatedAt": wire::time_to(saved["updatedAt"].as_f64().unwrap_or(0.0)) });
                let problems: Vec<Value> = saved["problems"].as_array().into_iter().flatten().map(wire::problem_to).collect();
                if !problems.is_empty() {
                    out["problems"] = problems.into();
                }
                ok(out)
            }
            ("LibraryService", "CheckGraph") => {
                let graph = wire::graph_from(field(&m, "graph").ok_or_else(|| invalid("graph: is required"))?);
                graph_shape(Some(&graph), "graph")?;
                let problems: Vec<Value> = self.check(&graph).iter().map(wire::problem_to).collect();
                ok(if problems.is_empty() { json!({}) } else { json!({ "problems": problems }) })
            }
            ("LibraryService", "GetSettings") => {
                let t = telemetry();
                ok(if t.as_object().is_some_and(|o| o.is_empty()) { json!({}) } else { json!({ "telemetry": t }) })
            }
            _ => Err(fail(501, "unimplemented", format!("no call {}", &req.path[1..]))),
        }
    }

    // ---------- the library: saved graphs and node types ----------

    /// Every node type a graph can use here: the core's flow types, then every type the host lists, by name.
    fn node_types(&mut self) -> Vec<Value> {
        let fresh = self.all_types.as_ref().is_some_and(|(_, at)| now_ms() - at < 5000.0);
        if !fresh {
            match self.host.load(&[], None, None) {
                Ok(types) => self.all_types = Some((types, now_ms())),
                Err(e) => {
                    eprintln!("buffaflow: node types: {e}");
                    self.all_types.get_or_insert((vec![], 0.0)).1 = now_ms();
                }
            }
        }
        let mut all = flow_node_types();
        let host = self.all_types.as_ref().map_or(&[][..], |t| t.0.as_slice());
        all.extend(host.iter().filter(|t| !t.name.starts_with("flow.")).cloned());
        all.sort_by(|a, b| a.name.cmp(&b.name));
        all.dedup_by(|a, b| a.name == b.name);
        all.iter().map(|t| buffaflow_core::json::to_value(t)).collect()
    }
    /// A graph's problems, against the host's node types (asked for in one call first).
    pub fn check(&mut self, graph: &Value) -> Vec<Value> {
        self.host.learn(graph, None, None);
        let host = self.host.clone();
        check_graph(graph, &|name| host.node_type(name)).iter().map(|p| buffaflow_core::json::to_value(p)).collect()
    }
    fn workflow_file(&self, id: &str) -> Answered<PathBuf> {
        if !valid_workflow_id(id) {
            return Err(invalid(format!("workflow id {id:?} must match ^[a-z0-9][a-z0-9_-]{{0,63}}$")));
        }
        Ok(self.workflows.join(format!("{id}.json")))
    }
    fn read_workflow(&self, id: &str) -> Answered<Option<Saved>> {
        let file = self.workflow_file(id)?;
        let textual = match std::fs::read_to_string(&file) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(fail(500, "internal", format!("{}: {e}", file.display()))),
        };
        let mtime = std::fs::metadata(&file).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
        let mut graph = parse_js(&textual).map_err(|e| fail(500, "internal", format!("{} isn't JSON: {e}", file.display())))?;
        let name = graph.as_object_mut().and_then(|o| o.shift_remove("name")).and_then(|n| n.as_str().filter(|n| !n.is_empty()).map(String::from));
        let archived_at = graph.as_object_mut().and_then(|o| o.shift_remove("archivedAt")).and_then(|n| n.as_f64().filter(|n| *n > 0.0));
        Ok(Some(Saved { name, archived_at, graph, updated_at: mtime.map_or(0.0, |d| d.as_millis() as f64) }))
    }
    /// Archive the workflow (`archived` true, now) or restore it, and answer when it was archived (none: it isn't).
    /// The file's time stays: archiving isn't an edit. One archived already keeps the time it was first archived.
    /// There are no trigger rules here, so nothing to pause.
    fn archive_workflow(&mut self, id: &str, archived: bool) -> Answered<Option<f64>> {
        let was = self.read_workflow(id)?.ok_or_else(|| fail(404, "not_found", format!("no workflow {id}")))?;
        let at = if archived { Some(was.archived_at.unwrap_or_else(|| now_ms() as f64)) } else { None };
        if at != was.archived_at {
            self.write_workflow(id, &was.graph, was.name, at)?;
            let file = self.workflow_file(id)?;
            let time = std::time::UNIX_EPOCH + std::time::Duration::from_millis(was.updated_at as u64);
            std::fs::File::options().write(true).open(&file).and_then(|f| f.set_modified(time)).map_err(|e| fail(500, "internal", format!("{}: {e}", file.display())))?;
        }
        Ok(at)
    }
    /// Saved even with problems; the answer lists them. No name (or an empty one) keeps the name the workflow has,
    /// and an archived workflow stays archived.
    fn save_workflow(&mut self, id: &str, graph: &Value, name: Option<&Value>) -> Answered<Value> {
        self.workflow_file(id)?;
        let name = match name {
            None => None,
            Some(Value::String(n)) => Some(n.trim().to_string()).filter(|n| !n.is_empty()),
            Some(_) => return Err(invalid("name: must be a string")),
        };
        if let Some(n) = name.as_ref().map(|n| n.chars().count()).filter(|n| *n > 200) {
            return Err(invalid(format!("name: is {n} characters long; the most is 200")));
        }
        let was = self.read_workflow(id).ok().flatten();
        let archived_at = was.as_ref().and_then(|w| w.archived_at);
        self.write_workflow(id, graph, name.or_else(|| was.and_then(|w| w.name)), archived_at)?;
        let updated = self.read_workflow(id)?.map_or(0.0, |w| w.updated_at);
        Ok(json!({ "id": id, "updatedAt": updated, "problems": self.check(graph) }))
    }
    fn write_workflow(&self, id: &str, graph: &Value, name: Option<String>, archived_at: Option<f64>) -> Answered<()> {
        let file = self.workflow_file(id)?;
        let mut out = Obj::new();
        if let Some(name) = name {
            out.insert("name".into(), name.into());
        }
        if let Some(at) = archived_at {
            out.insert("archivedAt".into(), at.into());
        }
        out.extend(graph.as_object().into_iter().flatten().filter(|(k, _)| *k != "name" && *k != "archivedAt").map(|(k, v)| (k.clone(), v.clone())));
        let io = |e: std::io::Error| fail(500, "internal", format!("{}: {e}", file.display()));
        std::fs::create_dir_all(&self.workflows).map_err(io)?;
        // Written beside it, then renamed over it: a reader never sees half a file.
        let temp = self.workflows.join(format!(".{id}.{}.{}.tmp", std::process::id(), crate::util::ulid(now_ms())));
        let pretty = buffaflow_core::json::to_string_pretty(&Value::Object(out));
        std::fs::write(&temp, pretty + "\n").and_then(|_| std::fs::rename(&temp, &file)).map_err(|e| {
            let _ = std::fs::remove_file(&temp);
            io(e)
        })
    }
    /// Every workflow in the folder, with its newest run; archived ones only when asked. A file that isn't JSON is left out.
    fn workflow_summaries(&mut self, scope: Option<&str>, include_archived: bool) -> Answered<Vec<Value>> {
        let mut ids: Vec<String> = std::fs::read_dir(&self.workflows)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|f| f.file_name().into_string().ok()?.strip_suffix(".json").filter(|id| valid_workflow_id(id)).map(String::from))
            .collect();
        ids.sort();
        let mut list = Vec::new();
        for id in ids {
            let Ok(Some(w)) = self.read_workflow(&id) else { continue };
            let mut summary = json!({ "id": id, "nodes": w.graph["nodes"].as_array().map_or(0, Vec::len), "updatedAt": w.updated_at });
            if let Some(name) = w.name {
                summary["name"] = name.into();
            }
            if let Some(at) = w.archived_at {
                if !include_archived {
                    continue;
                }
                summary["archivedAt"] = at.into();
            }
            let q = ListRunsQuery { workflow: Some(id), scope: scope.map(String::from), limit: Some(1.0), ..Default::default() };
            if let Some(last) = self.engine.list_runs(&q)?.runs.first() {
                summary["lastRun"] = json!({ "run": last.run, "status": last.status, "startedAt": last.started_at });
            }
            list.push(summary);
        }
        Ok(list)
    }

    // ---------- the runs UI's files ----------

    fn file(&self, path: &str) -> Answered<Reply> {
        let missing = || fail(404, "not_found", format!("no file {path}"));
        let html = |body: Vec<u8>| Reply::Full { status: 200, headers: vec![("content-type".into(), "text/html; charset=utf-8".into())], body };
        let Some(root) = self.ui.as_ref().filter(|ui| ui.join("index.html").is_file()) else {
            return if path == "/" || path == "/index.html" { Ok(html(PLACEHOLDER.as_bytes().to_vec())) } else { Err(missing()) };
        };
        let parts: Vec<String> = path.split('/').filter(|p| !p.is_empty()).map(|p| percent_decode(p, false)).collect();
        // Only what is inside the folder: no part may step out of it.
        if parts.iter().any(|p| p == ".." || p == "." || p.contains(['/', '\\', '\0'])) {
            return Err(missing());
        }
        let wanted = parts.iter().fold(root.clone(), |at, p| at.join(p));
        let has_extension = Path::new(path).extension().is_some();
        // A path the UI routes itself (/runs/run_…) gets its index.html; a missing asset is a 404.
        let found = if wanted.is_file() { wanted } else if !has_extension { root.join("index.html") } else { return Err(missing()) };
        let mime = match found.extension().and_then(|e| e.to_str()).unwrap_or("") {
            "html" => "text/html; charset=utf-8",
            "js" | "mjs" => "text/javascript; charset=utf-8",
            "css" => "text/css; charset=utf-8",
            "json" | "map" => "application/json",
            "svg" => "image/svg+xml",
            "png" => "image/png",
            "woff2" => "font/woff2",
            "ico" => "image/x-icon",
            _ => "application/octet-stream",
        };
        let body = std::fs::read(&found).map_err(|_| missing())?;
        Ok(Reply::Full { status: 200, headers: vec![("content-type".into(), mime.into())], body })
    }
}

/// One entry for a live view: a Server-Sent Event, or a WatchRunResponse in its envelope.
fn watch_message(wire: Wire, line: &str, entry: &Value) -> Vec<u8> {
    match wire {
        Wire::Json => format!("id: {}\ndata: {line}\n\n", entry["seq"]).into_bytes(),
        Wire::Connect => match wire::entry_to(entry) {
            Ok(e) => envelope(0, to_json(&json!({ "entry": e })).as_bytes()),
            Err(e) => envelope(2, to_json(&json!({ "error": { "code": "invalid_argument", "message": e.to_string() } })).as_bytes()),
        },
    }
}
/// What ends a live view: nothing for Server-Sent Events (the answer just ends), Connect's end-of-stream message.
fn watch_end(wire: Wire) -> Vec<u8> {
    match wire {
        Wire::Json => Vec::new(),
        Wire::Connect => envelope(2, b"{}"),
    }
}

/// Where traces go, for the settings page: never a header, a key or a password.
fn telemetry() -> Value {
    let mut t = Obj::new();
    let endpoint = std::env::var("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT").ok().filter(|e| !e.is_empty()).or_else(|| std::env::var("OTEL_EXPORTER_OTLP_ENDPOINT").ok().filter(|e| !e.is_empty()));
    if let Some(endpoint) = endpoint {
        // Without its `user:pass@`, query or fragment (where tokens go).
        let clean = endpoint.split(['?', '#']).next().unwrap_or("");
        let clean = match clean.split_once("://") {
            Some((scheme, rest)) => {
                let (authority, path) = rest.split_once('/').map_or((rest, String::new()), |(a, p)| (a, format!("/{p}")));
                format!("{scheme}://{}{path}", authority.rsplit('@').next().unwrap_or(authority))
            }
            None => clean.rsplit('@').next().unwrap_or(clean).to_string(),
        };
        t.insert("endpoint".into(), clean.into());
    }
    if let Some(service) = std::env::var("OTEL_SERVICE_NAME").ok().filter(|s| !s.is_empty()) {
        t.insert("service".into(), service.into());
    }
    t.into()
}

const PLACEHOLDER: &str = r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>buffaflow dev</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#222}
code{background:#f2f2f2;padding:.1em .3em;border-radius:3px}@media(prefers-color-scheme:dark){body{background:#111;color:#ddd}code{background:#222}}</style>
</head><body>
<h1>buffaflow dev</h1>
<p>The API is up. No runs UI is being served: build it (<code>pnpm --filter @buffaflow/ui build</code>) and start again with <code>--ui packages/ui/dist</code>.</p>
<p>Meanwhile: <a href="/v1/runs?failedFirst=1">/v1/runs</a></p>
</body></html>
"#;

#[cfg(test)]
mod tests {
    use super::*;

    fn call(app: &mut App, method: &str, path: &str, body: Value) -> (u16, Value) {
        let (path, query) = path.split_once('?').unwrap_or((path, ""));
        let req = Request { method: method.into(), path: path.into(), query: query.into(), headers: vec![("content-type".into(), "application/json".into())], body: to_json(&body).into_bytes() };
        match app.handle(req) {
            Reply::Full { status, body, .. } => (status, parse_js(std::str::from_utf8(&body).unwrap()).unwrap()),
            _ => panic!("a stream"),
        }
    }
    fn ids(list: &Value) -> Vec<&str> {
        list["workflows"].as_array().into_iter().flatten().map(|w| w["id"].as_str().unwrap()).collect()
    }

    /// Archive and restore, as `buffaflow dev` in TypeScript does them (packages/cli/test/library-connect.test.ts):
    /// out of the list unless asked, nothing deleted, the file's time kept, over HTTP and over Connect.
    #[test]
    fn archives_a_workflow_and_restores_it() {
        let dir = std::env::temp_dir().join(format!("buffaflow-archive-{}-{}", std::process::id(), crate::util::ulid(now_ms())));
        let mut app = App::open(":memory:", None).unwrap();
        app.workflows = dir.clone();
        let graph = json!({ "nodes": [{ "id": "a", "type": "flow.nobody" }], "wires": [] });
        let lib = "/buffaflow.v1.LibraryService";
        for id in ["keep", "old"] {
            assert_eq!(call(&mut app, "PUT", &format!("/v1/workflows/{id}"), json!({ "graph": graph, "name": "Named" })).0, 200);
        }
        let saved = call(&mut app, "GET", "/v1/workflows/old", json!({})).1["updatedAt"].clone();

        let (status, done) = call(&mut app, "POST", &format!("{lib}/ArchiveWorkflow"), json!({ "workflow": "old", "archived": true }));
        assert_eq!(status, 200);
        assert_eq!(done["id"], json!("old"));
        let when = done["archivedAt"].as_str().expect("a Timestamp").to_string();
        assert_eq!(ids(&call(&mut app, "POST", &format!("{lib}/ListWorkflows"), json!({})).1), ["keep"]);
        assert_eq!(ids(&call(&mut app, "GET", "/v1/workflows", json!({})).1), ["keep"]);
        let all = call(&mut app, "POST", &format!("{lib}/ListWorkflows"), json!({ "includeArchived": true })).1;
        assert_eq!(ids(&all), ["keep", "old"]);
        assert_eq!(all["workflows"][1]["archivedAt"], json!(when));
        assert!(all["workflows"][0].get("archivedAt").is_none());
        let all = call(&mut app, "GET", "/v1/workflows?includeArchived=1", json!({})).1;
        let at = all["workflows"][1]["archivedAt"].as_f64().expect("milliseconds");
        assert_eq!(wire::time_to(at), json!(when));

        // Nothing deleted: the graph, the name and the file's time are as they were; the file says when.
        let got = call(&mut app, "GET", "/v1/workflows/old", json!({})).1;
        assert_eq!(got, json!({ "id": "old", "name": "Named", "graph": graph, "updatedAt": saved, "archivedAt": at }));
        assert_eq!(call(&mut app, "POST", &format!("{lib}/GetWorkflow"), json!({ "id": "old" })).1["archivedAt"], json!(when));
        let file = parse_js(&std::fs::read_to_string(dir.join("old.json")).unwrap()).unwrap();
        assert_eq!(file, json!({ "name": "Named", "archivedAt": at, "nodes": graph["nodes"], "wires": [] }));

        // Asked again: the first time is kept. A save keeps it archived.
        assert_eq!(call(&mut app, "POST", "/v1/workflows/old/archive", json!({ "archived": true })).1, json!({ "id": "old", "archivedAt": at }));
        assert_eq!(call(&mut app, "PUT", "/v1/workflows/old", json!({ "graph": graph })).0, 200);
        assert_eq!(call(&mut app, "GET", "/v1/workflows/old", json!({})).1["archivedAt"], json!(at));
        assert_eq!(ids(&call(&mut app, "GET", "/v1/workflows", json!({})).1), ["keep"]);

        // Restore, twice: back in the list, no time in the answer or the file, the name kept.
        for _ in 0..2 {
            assert_eq!(call(&mut app, "POST", &format!("{lib}/ArchiveWorkflow"), json!({ "workflow": "old" })).1, json!({ "id": "old" }));
        }
        assert_eq!(ids(&call(&mut app, "GET", "/v1/workflows", json!({})).1), ["keep", "old"]);
        let file = parse_js(&std::fs::read_to_string(dir.join("old.json")).unwrap()).unwrap();
        assert_eq!(file, json!({ "name": "Named", "nodes": graph["nodes"], "wires": [] }));

        // One that isn't there, an id that can't be one, and a body that doesn't say which.
        assert_eq!(call(&mut app, "POST", &format!("{lib}/ArchiveWorkflow"), json!({ "workflow": "nope", "archived": true })).0, 404);
        assert_eq!(call(&mut app, "POST", &format!("{lib}/ArchiveWorkflow"), json!({ "workflow": "No Such", "archived": true })).0, 400);
        assert_eq!(call(&mut app, "POST", "/v1/workflows/old/archive", json!({})).0, 400);
        assert_eq!(call(&mut app, "POST", "/v1/workflows/old/archive", json!({ "archived": "yes" })).0, 400);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
