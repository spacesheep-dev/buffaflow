//! `buffaflow`: run graph workflows on this machine, from one binary. The command line follows the TS CLI's
//! (packages/cli): `run`, `resume`, `signal`, `cancel`, `ls`, `show`, `history`, `check`, `replay`, `export`, `dev`.
use buffaflow::app::{graph_shape, App, Msg, Printing};
use buffaflow::http;
use buffaflow::print::{brief, run_summary, run_table, JournalPrinter};
use buffaflow::replay::{parse_journal, replay};
use buffaflow::sqlite::{self, SqliteStore};
use buffaflow_core::{check_graph, parse_js, to_json, BlobRef, Error, Host, ListRunsQuery, RunView, Signal, StartRequest, Store};
use buffaflow_core::json::{json, Value};
use std::collections::HashMap;
use std::io::{IsTerminal, Read};
use std::path::Path;
use std::sync::mpsc::channel;

const USAGE: &str = "buffaflow: run graph workflows on this machine

  run <graph.json> [--input x.json] --host http://…   run until it ends or waits
  resume <run>                                        carry on a run (after a crash, or a wait that's due)
  signal <run> <name> [payload]                       send an event or an answer, then carry on
  cancel <run> [--reason text]                        stop a run
  ls [--status failed,waiting] [--workflow id]        runs, failed first
  show <run>                                          a run and each step's state
  history <run>                                       its journal, one line per entry
  check <graph.json> [--host http://…]                a graph's problems, every one
  replay <run.jsonl>                                  rebuild a run from a journal and check it matches
  export <run> > run.jsonl                            a run's journal as a file
  dev [--port 7420] [--host http://…]                 the HTTP and Connect API and the runs UI, waking runs when they're due
  host-check <url>                                    does a host serve what the desktop app reads (docs/hosts.md)? Read-only;
                                                      the key from $BUFFAFLOW_HOST_KEY when it signs people in

Every command takes --db <file> (default runs.sqlite, or $BUFFAFLOW_DB) and --json.
--host is the host's URL (or $BUFFAFLOW_HOST): flow nodes run in here, every other node is sent there
(HostService over Connect: RunStep, CancelJob, ListNodeTypes). --protos <set.json> with --connect http://… adds a
node type for each RPC tagged (buffaflow.v1.node) in buf's descriptor set (buf build -o set.json), run as that RPC
at the Connect URL; run, resume, signal, cancel, check and dev take them.
run takes --scope, --workflow and --start-key. run, resume and signal take --wait <duration> (default 60s): how long
to stay for a retry or a timer before leaving the run to resume or dev. One process drives a run at a time: a
command is refused while another process has work out on that run. dev takes --workflows <folder> (default workflows) and --ui <folder>
(the runs UI's build, packages/ui/dist; or $BUFFAFLOW_UI).";

/// A usage mistake: exit code 2.
struct Usage(String);
enum Failed {
    Usage(String),
    Other(String),
}
impl From<Usage> for Failed {
    fn from(u: Usage) -> Self {
        Failed::Usage(u.0)
    }
}
impl From<Error> for Failed {
    fn from(e: Error) -> Self {
        Failed::Other(e.to_string())
    }
}

struct Args {
    positional: Vec<String>,
    flags: HashMap<String, String>,
}
impl Args {
    fn parse(argv: &[String]) -> Args {
        const BOOLEAN: [&str; 6] = ["json", "help", "memory", "no-color", "quiet", "strict"];
        let mut args = Args { positional: vec![], flags: HashMap::new() };
        let mut i = 0;
        while i < argv.len() {
            let a = &argv[i];
            if a == "--" {
                args.positional.extend(argv[i + 1..].iter().cloned());
                break;
            }
            match a.strip_prefix("--") {
                Some(flag) => match flag.split_once('=') {
                    Some((k, v)) => _ = args.flags.insert(k.into(), v.into()),
                    None if BOOLEAN.contains(&flag) || i + 1 >= argv.len() => _ = args.flags.insert(flag.into(), "true".into()),
                    None => {
                        i += 1;
                        args.flags.insert(flag.into(), argv[i].clone());
                    }
                },
                None => args.positional.push(a.clone()),
            }
            i += 1;
        }
        args
    }
    fn flag(&self, name: &str) -> Option<&str> {
        self.flags.get(name).map(String::as_str)
    }
    fn on(&self, name: &str) -> bool {
        self.flags.contains_key(name)
    }
    fn need(&self, i: usize, what: &str) -> Result<&str, Usage> {
        self.positional.get(i).map(String::as_str).ok_or_else(|| Usage(format!("missing {what}")))
    }
    fn db(&self) -> String {
        if self.on("memory") {
            return ":memory:".into();
        }
        self.flag("db").map(String::from).or_else(|| std::env::var("BUFFAFLOW_DB").ok().filter(|d| !d.is_empty())).unwrap_or("runs.sqlite".into())
    }
    fn host(&self) -> Option<String> {
        self.flag("host").map(String::from).or_else(|| std::env::var("BUFFAFLOW_HOST").ok()).filter(|h| !h.is_empty())
    }
}

fn read_json(path: &str, what: &str) -> Result<Value, Usage> {
    let text = std::fs::read_to_string(path).map_err(|_| Usage(format!("can't read {what} {path}")))?;
    parse_js(&text).map_err(|e| Usage(format!("{what} {path} isn't JSON: {e}")))
}
/// JSON typed inline, or a file of it.
fn json_arg(text: &str, what: &str) -> Result<Value, Usage> {
    let t = text.trim();
    let looks = t.starts_with(['{', '[', '"', '-']) || t.starts_with(|c: char| c.is_ascii_digit()) || matches!(t, "true" | "false" | "null");
    match parse_js(t) {
        Ok(v) if looks => Ok(v),
        Err(e) if looks && !Path::new(text).is_file() => Err(Usage(format!("{what} isn't JSON: {e}"))),
        _ if Path::new(text).is_file() => read_json(text, what),
        _ => Err(Usage(format!("{what} {text}: no such file, and not JSON"))),
    }
}
fn read_graph(path: &str) -> Result<Value, Usage> {
    let graph = read_json(path, "graph")?;
    if !graph["nodes"].is_array() || !graph["wires"].is_array() {
        return Err(Usage(format!("{path} isn't a graph: it needs nodes and wires")));
    }
    graph_shape(Some(&graph), "graph").map_err(|f| Usage(format!("{path}: {}", f.message)))?;
    Ok(graph)
}
fn wait_ms(args: &Args) -> Result<f64, Usage> {
    match args.flag("wait") {
        None => Ok(60_000.0),
        Some("0") => Ok(0.0),
        Some(w) => buffaflow_core::util::duration_ms(w).ok_or_else(|| Usage(format!("not a duration: {w:?} (try \"30s\", \"200ms\", \"5m\")"))),
    }
}

fn cmd_run(args: &Args, color: bool) -> Result<i32, Failed> {
    let graph = read_graph(args.need(0, "the graph: buffaflow run <graph.json>")?)?;
    let input = args.flag("input").map(|i| json_arg(i, "input")).transpose()?.unwrap_or(json!({}));
    let max_wait = wait_ms(args)?;
    let (as_json, host) = (args.on("json"), args.host());
    let quiet = as_json || args.on("quiet");
    if host.is_none() && !quiet && !args.on("protos") {
        eprintln!("no host: every node that isn't a flow node fails without one (--host http://…)");
    }
    let mut app = App::open(&args.db(), host)?;
    use_protos(&app.host, args)?;
    app.color = color;
    let scope = args.flag("scope").unwrap_or("local").to_string();
    app.host.learn(&graph, Some(&scope), None);
    // The run's id isn't known until it starts: its entries are kept, and printed once it is.
    let req = StartRequest { scope, workflow: args.flag("workflow").map(String::from), graph, input: Some(input), start_key: args.flag("start-key").map(String::from), actor: None, trace: None };
    let started = app.start_printing(req, !quiet)?;
    if started.existing && !quiet {
        println!("start key {:?} is {}'s already: not started again", args.flag("start-key").unwrap_or(""), started.run);
    }
    let view = app.settle(&started.run, max_wait)?;
    Ok(report(&view, as_json))
}

/// How the run stands, and what to do next when it isn't over. The exit code: 1 for a failed run.
fn report(view: &RunView, as_json: bool) -> i32 {
    let r = &view.index;
    if as_json {
        println!("{}", to_json(view));
    } else if r.status == "waiting" || r.status == "running" {
        println!("\n{} is {}{}", r.run, r.status, r.summary.as_ref().map_or(String::new(), |s| format!(": {s}")));
        for wait in view.steps.iter().filter(|s| s.status == "waiting").filter_map(|s| s.waiting_on.as_ref()?.matching.as_ref()) {
            let wher = wait.get("where").map_or(String::new(), |w| format!(" '{}'", to_json(w)));
            println!("  send it:   buffaflow signal {} {}{wher}", r.run, wait["name"].as_str().unwrap_or(""));
        }
        println!("  carry on:  buffaflow resume {}   (or keep buffaflow dev running)", r.run);
    }
    (r.status == "failed") as i32
}

const TERMINAL: [&str; 3] = ["done", "failed", "cancelled"];

fn open(args: &Args, color: bool) -> Result<App, Failed> {
    let mut app = App::open(&args.db(), args.host())?;
    app.color = color;
    use_protos(&app.host, args)?;
    Ok(app)
}
/// --protos and --connect: node types from a host's protos, each run as its RPC.
fn use_protos(host: &buffaflow::host::HttpHost, args: &Args) -> Result<(), Usage> {
    let Some(path) = args.flag("protos") else { return Ok(()) };
    let base = args.flag("connect").ok_or_else(|| Usage("--protos needs --connect http://…, where its RPCs are called".into()))?;
    let set = read_json(path, "descriptor set")?;
    let types = buffaflow_core::node_types_from(&set);
    if types.is_empty() {
        return Err(Usage(format!("{path} has no RPC tagged (buffaflow.v1.node) or message tagged (buffaflow.v1.value)")));
    }
    host.use_protos(base, types, buffaflow_core::protos::ref_ports(&set));
    Ok(())
}
fn get_run(app: &mut App, run: &str) -> Result<RunView, Failed> {
    app.engine.get_run(run)?.ok_or_else(|| Failed::Other(format!("no run {run} here (runs file: {})", app.db)))
}

/// Wake or signal a run this process may drive, then follow it until it settles.
fn carry_on(app: &mut App, args: &Args, run: &str, act: impl FnOnce(&mut App) -> Result<(), Error>) -> Result<i32, Failed> {
    get_run(app, run)?;
    let as_json = args.on("json");
    if !as_json && !args.on("quiet") {
        app.printing = Printing::Run(run.to_string());
    }
    app.own(run)?;
    act(app)?;
    let view = app.settle(run, wait_ms(args)?)?;
    Ok(report(&view, as_json))
}

fn cmd_resume(args: &Args, color: bool) -> Result<i32, Failed> {
    let run = args.need(0, "the run: buffaflow resume <run>")?;
    let mut app = open(args, color)?;
    let view = get_run(&mut app, run)?;
    let r = &view.index;
    if TERMINAL.contains(&r.status.as_str()) {
        println!("{run} is {} already: nothing to resume", r.status);
        return Ok((r.status == "failed") as i32);
    }
    if !args.on("json") {
        println!("{}  resuming {run}: {}, {} steps done", buffaflow::util::clock_time(buffaflow::util::now_ms()), r.status, r.steps);
    }
    carry_on(&mut app, args, run, |app| app.engine.wake(run))
}

fn cmd_signal(args: &Args, color: bool) -> Result<i32, Failed> {
    const HOW: &str = "buffaflow signal <run> <name> [payload]";
    let run = args.need(0, &format!("the run: {HOW}"))?;
    let name = args.need(1, &format!("the signal's name: {HOW}"))?;
    let payload = args.positional.get(2).map(|p| json_arg(p, "payload")).transpose()?;
    let id = args.flag("id").map(String::from).unwrap_or_else(|| format!("sig_{}", buffaflow::util::ulid(buffaflow::util::now_ms())));
    let mut app = open(args, color)?;
    carry_on(&mut app, args, run, |app| app.engine.signal(run, Signal { id, name: name.to_string(), payload }))
}

fn cmd_cancel(args: &Args, color: bool) -> Result<i32, Failed> {
    let run = args.need(0, "the run: buffaflow cancel <run>")?;
    let mut app = open(args, color)?;
    let before = get_run(&mut app, run)?;
    let as_json = args.on("json");
    if !as_json {
        app.printing = Printing::Run(run.to_string());
    }
    app.own(run)?;
    app.engine.cancel(run, args.flag("reason").unwrap_or("cancelled from the command line"))?;
    let view = app.settle(run, 0.0)?;
    if as_json {
        println!("{}", to_json(&view));
    } else if TERMINAL.contains(&before.index.status.as_str()) {
        println!("{run} was {} already: nothing to cancel", before.index.status);
    }
    Ok(0)
}

fn cmd_ls(args: &Args) -> Result<i32, Failed> {
    let app = open(args, false)?;
    let limit = match args.flag("limit") {
        None => 50.0,
        Some(l) => l.parse::<f64>().ok().filter(|l| *l >= 1.0 && l.fract() == 0.0).ok_or_else(|| Usage(format!("--limit {l} isn't a count")))?,
    };
    let q = ListRunsQuery {
        failed_first: true,
        limit: Some(limit),
        status: args.flag("status").map(|s| s.split(',').map(String::from).collect()),
        workflow: args.flag("workflow").map(String::from),
        ..Default::default()
    };
    let runs = app.engine.list_runs(&q)?.runs;
    println!("{}", if args.on("json") { to_json(&runs) } else { run_table(&runs, buffaflow::util::now_ms()) });
    Ok(0)
}

fn cmd_show(args: &Args) -> Result<i32, Failed> {
    let run = args.need(0, "the run: buffaflow show <run>")?;
    let mut app = open(args, false)?;
    let view = get_run(&mut app, run)?;
    println!("{}", if args.on("json") { to_json(&view) } else { run_summary(&view) });
    Ok(0)
}

fn cmd_history(args: &Args, color: bool) -> Result<i32, Failed> {
    let run = args.need(0, "the run: buffaflow history <run>")?;
    let mut app = open(args, color)?;
    get_run(&mut app, run)?;
    let mut printer = JournalPrinter::new(color);
    let mut after = 0;
    loop {
        let page = app.engine.list_run_events(run, after, Some(500))?;
        let Some(last) = page.last() else { break };
        after = last.seq;
        for e in &page {
            let line = e.line();
            if args.on("json") {
                println!("{line}");
            } else if let Some(text) = parse_js(&line).ok().and_then(|v| printer.line(&v)) {
                println!("{text}");
            }
        }
    }
    Ok(0)
}

fn cmd_check(args: &Args) -> Result<i32, Failed> {
    let path = args.need(0, "the graph: buffaflow check <graph.json>")?;
    // Not read_graph: a graph with the wrong shape is a problem to report, not a usage mistake.
    let graph = read_json(path, "graph")?;
    let mut problems: Vec<Value> = match graph_shape(Some(&graph), "graph") {
        Err(shape) => vec![json!({ "message": shape.message, "severity": "error" })],
        Ok(()) => {
            let host = args.host();
            if host.is_none() && !args.on("json") && !args.on("protos") {
                eprintln!("no host: only flow node types are known, so every other type is reported (--host http://…)");
            }
            let (tx, _rx) = channel::<Msg>();
            let host = buffaflow::host::HttpHost::new(host, move |a| _ = tx.send(Msg::Answer(a)));
            use_protos(&host, args)?;
            host.learn(&graph, None, None);
            check_graph(&graph, &|name| host.node_type(name)).iter().map(|p| buffaflow_core::json::to_value(p)).collect()
        }
    };
    problems.sort_by_key(|p| p["severity"] != json!("error"));
    let errors = problems.iter().filter(|p| p["severity"] == json!("error")).count();
    if args.on("json") {
        println!("{}", to_json(&json!({ "problems": problems })));
    } else if problems.is_empty() {
        println!("✓ {path}: no problems");
    } else {
        for p in &problems {
            let at: Vec<&str> = ["node", "port", "wire"].iter().filter_map(|k| p[*k].as_str()).collect();
            println!("{} {}{}", if p["severity"] == json!("error") { "✗" } else { "!" }, if at.is_empty() { String::new() } else { format!("{}: ", at.join(".")) }, p["message"].as_str().unwrap_or(""));
        }
        println!("{path}: {errors} error{}, {} warning{}", if errors == 1 { "" } else { "s" }, problems.len() - errors, if problems.len() - errors == 1 { "" } else { "s" });
    }
    Ok((errors > 0) as i32)
}

fn cmd_replay(args: &Args) -> Result<i32, Failed> {
    let path = args.need(0, "the journal: buffaflow replay <run.jsonl>")?;
    let text = if path == "-" {
        let mut text = String::new();
        std::io::stdin().read_to_string(&mut text).map_err(|_| Usage("can't read the journal from stdin".into()))?;
        text
    } else {
        std::fs::read_to_string(path).map_err(|_| Usage(format!("can't read {path}")))?
    };
    let host_file = args.flag("host").map(|h| read_json(h, "host file")).transpose()?;
    let store = match args.flag("db") {
        Some(db) if !Path::new(db).is_file() => return Err(Usage(format!("no runs file {db}")).into()),
        Some(db) => Some(SqliteStore(sqlite::open(db)?)),
        None => None,
    };
    let blob = |r: &Value| -> Option<Value> {
        let bytes = store.as_ref()?.get_blob(&BlobRef { blob: r["blob"].as_str()?.into(), bytes: r["bytes"].as_u64()? }).ok()?;
        buffaflow_core::json::from_slice(&bytes).ok()
    };
    let journal = parse_journal(&text).map_err(Usage)?;
    let r = replay(&journal, store.is_some().then_some(&blob), host_file.as_ref()).map_err(Failed::Other)?;
    if args.on("json") {
        let mut out = json!({ "run": r.run, "expected": r.expected, "matched": r.matched, "status": r.status });
        if let Some((seq, expected, got)) = &r.diff {
            out["diff"] = json!({ "seq": seq, "expected": expected, "got": got });
        }
        println!("{}", to_json(&out));
    } else if let Some((seq, expected, got)) = &r.diff {
        println!("✗ {}: {} of {} entries match; entry {seq} differs", r.run, r.matched, r.expected);
        println!("  journal: {}", expected.as_ref().map_or("(nothing)".into(), |e| brief(e, 300)));
        println!("  replay:  {}", got.as_ref().map_or("(nothing)".into(), |e| brief(e, 300)));
    } else {
        println!("✓ {}: the engine wrote the same {} entries (run {})", r.run, r.expected, r.status.as_deref().unwrap_or("?"));
    }
    Ok(r.diff.is_some() as i32)
}

fn cmd_export(args: &Args) -> Result<i32, Failed> {
    let run = args.need(0, "the run: buffaflow export <run> > run.jsonl")?;
    let app = App::open(&args.db(), None)?;
    print!("{}", app.engine.export_journal(run).map_err(|_| Failed::Other(format!("no run {run} here (runs file: {})", app.db)))?);
    Ok(0)
}

fn cmd_host_check(args: &Args) -> Result<i32, Failed> {
    let url = args.need(0, "the host: buffaflow host-check https://…")?;
    let key = std::env::var("BUFFAFLOW_HOST_KEY").ok();
    let (lines, code) = buffaflow::host_check::run(url, key.as_deref());
    println!("{}", lines.join("\n"));
    Ok(code)
}

fn cmd_dev(args: &Args, color: bool) -> Result<i32, Failed> {
    let port = args.flag("port").map(String::from).or_else(|| std::env::var("PORT").ok()).unwrap_or("7420".into());
    let port: u16 = port.parse().map_err(|_| Usage(format!("--port {port} isn't a port")))?;
    let mut app = App::open(&args.db(), args.host())?;
    use_protos(&app.host, args)?;
    app.color = color;
    app.printing = if args.on("quiet") { Printing::Nothing } else { Printing::Every };
    app.workflows = args.flag("workflows").unwrap_or("workflows").into();
    app.ui = args.flag("ui").map(String::from).or_else(|| std::env::var("BUFFAFLOW_UI").ok()).filter(|u| !u.is_empty()).map(Into::into);
    let listener = std::net::TcpListener::bind(("127.0.0.1", port)).map_err(|e| Failed::Other(format!("can't listen on 127.0.0.1:{port}: {e}")))?;
    let url = format!("http://127.0.0.1:{}", listener.local_addr().map_or(port, |a| a.port()));
    let tx = std::sync::Mutex::new(app.tx.clone());
    http::serve(listener, move |req| {
        let (to, reply) = channel();
        let sent = tx.lock().map(|tx| tx.send(Msg::Http(req, to)).is_ok()).unwrap_or(false);
        let gone = || http::Reply::Full { status: 503, headers: vec![], body: b"{\"error\":{\"code\":\"unavailable\",\"message\":\"the engine has stopped\"}}".to_vec() };
        if sent { reply.recv().unwrap_or_else(|_| gone()) } else { gone() }
    });
    let ui = match &app.ui {
        Some(ui) if ui.join("index.html").is_file() => "runs UI".to_string(),
        Some(ui) => format!("placeholder page (no index.html in {})", ui.display()),
        None => "placeholder page (no --ui folder)".to_string(),
    };
    let host = app.host.base.clone().unwrap_or("none (--host http://…)".into());
    println!("buffaflow dev on {url}  ({ui}; the API is Connect at {url}/buffaflow.v1.EngineService; runs file {}; workflows in {}; host {host})", app.db, app.workflows.display());
    println!("Ctrl-C to stop. Waiting runs wake on time while this runs.");
    app.serve()
}

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let command = argv.first().map(String::as_str).unwrap_or("");
    if matches!(command, "" | "help" | "--help" | "-h") {
        println!("{USAGE}");
        std::process::exit(if command.is_empty() { 2 } else { 0 });
    }
    let args = Args::parse(&argv[1..]);
    if args.on("help") {
        println!("{USAGE}");
        return;
    }
    let color = std::io::stdout().is_terminal() && std::env::var_os("NO_COLOR").is_none() && !args.on("no-color");
    let done = match command {
        "run" => cmd_run(&args, color),
        "resume" => cmd_resume(&args, color),
        "signal" => cmd_signal(&args, color),
        "cancel" => cmd_cancel(&args, color),
        "ls" => cmd_ls(&args),
        "show" => cmd_show(&args),
        "history" => cmd_history(&args, color),
        "check" => cmd_check(&args),
        "replay" => cmd_replay(&args),
        "export" => cmd_export(&args),
        "dev" => cmd_dev(&args, color),
        "host-check" => cmd_host_check(&args),
        other => Err(Failed::Usage(format!("no command \"{other}\""))),
    };
    std::process::exit(match done {
        Ok(code) => code,
        Err(Failed::Usage(message)) => {
            eprintln!("buffaflow: {message}\nrun buffaflow --help for the commands");
            2
        }
        Err(Failed::Other(message)) => {
            eprintln!("buffaflow: {message}");
            1
        }
    });
}
