//! One line per journal entry, with its time: what `run` and `dev` print, as the TS CLI's print.ts has them.
use crate::util::{clock_time, format_duration};
use buffaflow_core::json::Value;
use std::collections::HashMap;

/// Short JSON for a line: cut to `max` characters.
pub fn brief(v: &Value, max: usize) -> String {
    let text = buffaflow_core::to_json(v);
    if text.chars().count() > max {
        text.chars().take(max - 1).collect::<String>() + "…"
    } else {
        text
    }
}

pub fn describe_wait(wait: &Value, deadline: Option<f64>) -> String {
    let on = wait["on"].as_str().unwrap_or("");
    let what = if on == "time" {
        format!("until {}", wait["until"].as_f64().map_or("?".into(), clock_time))
    } else if let Some(m) = wait.get("match") {
        format!("{on} \"{}\"{}", m["name"].as_str().unwrap_or(""), m.get("where").map_or(String::new(), |w| format!(" {}", brief(w, 40))))
    } else {
        on.to_string()
    };
    let until = deadline.filter(|_| on != "time").map_or(String::new(), |d| format!(", gives up {}", clock_time(d)));
    format!("{what}{until}")
}

/// Prints entries as they arrive. Keeps when each step started, so a step's done line has how long it took.
pub struct JournalPrinter {
    started: HashMap<String, f64>,
    width: usize,
    pub color: bool,
}
impl JournalPrinter {
    pub fn new(color: bool) -> Self {
        JournalPrinter { started: HashMap::new(), width: 14, color }
    }
    fn paint(&self, code: &str, text: &str) -> String {
        if self.color {
            format!("\x1b[{code}m{text}\x1b[0m")
        } else {
            text.into()
        }
    }
    /// An entry (the journal's JSON) as its line.
    pub fn line(&mut self, e: &Value) -> Option<String> {
        let at = e["at"].as_f64().unwrap_or(0.0);
        let time = self.paint("2", &clock_time(at));
        let s = |key: &str| e[key].as_str().unwrap_or("");
        let step = format!("{:<w$}", s("step"), w = self.width);
        Some(match s("type") {
            "run_started" => {
                let nodes = e["graph"]["nodes"].as_array().map_or(&[][..], Vec::as_slice);
                self.width = nodes.iter().map(|n| n["id"].as_str().map_or(0, |id| id.chars().count()) + 2).max().unwrap_or(0).max(14);
                let version = e["graph"]["version"].as_str().filter(|v| !v.is_empty()).unwrap_or("(no version)");
                format!("{time}  {} {} started: {} node{}, graph {version}", self.paint("1", "run"), s("run"), nodes.len(), if nodes.len() == 1 { "" } else { "s" })
            }
            "step_started" => {
                self.started.insert(s("step").into(), at);
                let attempt = e["attempt"].as_u64().unwrap_or(1);
                format!("{time}  {} {step} started{}", self.paint("36", "▶"), if attempt > 1 { format!(" (attempt {attempt})") } else { String::new() })
            }
            "step_done" => {
                let took = self.started.get(s("step")).map_or(String::new(), |began| format!("  {}", format_duration(at - began)));
                let outputs = match e["outputs"].get("blob") {
                    Some(_) => format!("blob {} bytes", e["outputs"]["bytes"]),
                    None => brief(&e["outputs"], 50),
                };
                let port = if s("port") == "then" { String::new() } else { format!(" → {}", s("port")) };
                format!("{time}  {} {step} done{port}{took}{}", self.paint("32", "✓"), if outputs.is_empty() || outputs == "{}" { String::new() } else { format!("  {outputs}") })
            }
            "step_waiting" => format!("{time}  {} {step} waits on {}", self.paint("33", "⏸"), describe_wait(&e["wait"], e["deadline"].as_f64())),
            "step_failed" => {
                let then = &e["then"];
                let next = if let Some(at) = then["retryAt"].as_f64() {
                    format!("retry at {}", clock_time(at))
                } else if then.get("port").is_some() {
                    "→ failed port".into()
                } else if then.get("ask").is_some() {
                    "asks a person (retry, skip or fail)".into()
                } else {
                    "run fails".into()
                };
                format!("{time}  {} {step} failed (attempt {}): {}; {next}", self.paint("31", "✗"), e["attempt"], s("message"))
            }
            "signal_received" => {
                let payload = e["signal"].get("payload").map_or(String::new(), |p| format!(" {}", brief(p, 50)));
                format!("{time}  {} {:<w$} {}{payload}", self.paint("35", "↘"), "signal", e["signal"]["name"].as_str().unwrap_or(""), w = self.width)
            }
            "signal_taken" => format!("{time}  {} {step} takes the signal", self.paint("35", "↪")),
            "step_timed_out" => format!("{time}  {} {step} timed out{}", self.paint("33", "⌛"), if e["port"].is_string() { " → timeout" } else { "; it fails" }),
            "job_cancel_requested" => format!("{time}  {} {step} asked to cancel job {}", self.paint("33", "⊘"), s("job")),
            "step_reset" => format!("{time}  {} {step} {} by hand", self.paint("36", "↺"), if s("by") == "retry" { "retried" } else { "reset" }),
            "state_set" => {
                let value = if e["value"].get("blob").is_some() { "blob".into() } else { brief(&e["value"], 50) };
                format!("{time}  {} {:<w$} {} = {value}", self.paint("2", "="), "state", s("field"), w = self.width)
            }
            "run_ended" => {
                let color = match s("status") {
                    "done" => "1;32",
                    "failed" => "1;31",
                    _ => "1;33",
                };
                let why = e["reason"].as_str().filter(|r| !r.is_empty()).map_or(String::new(), |r| format!(": {r}"));
                let outputs = e["outputs"].as_object().filter(|o| !o.is_empty()).map_or(String::new(), |_| format!("  {}", brief(&e["outputs"], 80)));
                format!("{time}  {}{why}{outputs}", self.paint(color, &format!("■ run {}", s("status"))))
            }
            _ => return None,
        })
    }
}

/// Rows as columns, each as wide as its longest cell.
pub fn table(rows: &[Vec<String>]) -> String {
    let cols = rows.first().map_or(0, Vec::len);
    let widths: Vec<usize> = (0..cols).map(|i| rows.iter().map(|r| r.get(i).map_or(0, |c| c.chars().count())).max().unwrap_or(0)).collect();
    let line = |r: &Vec<String>| {
        let cells: Vec<String> = r.iter().enumerate().map(|(i, c)| if i + 1 == r.len() { c.clone() } else { format!("{c}{}", " ".repeat(widths[i].saturating_sub(c.chars().count()))) }).collect();
        cells.join("  ").trim_end().to_string()
    };
    rows.iter().map(line).collect::<Vec<_>>().join("\n")
}

/// `ls`: one row per run.
pub fn run_table(rows: &[buffaflow_core::RunIndexRow], now: f64) -> String {
    if rows.is_empty() {
        return "no runs yet: buffaflow run <graph.json>".into();
    }
    let mut out = vec![["RUN", "STATUS", "WORKFLOW", "STEPS", "STARTED", "TOOK", "SUMMARY"].map(String::from).to_vec()];
    for r in rows {
        let workflow = if r.workflow.is_empty() { "-".to_string() } else { r.workflow.clone() };
        out.push(vec![r.run.clone(), r.status.clone(), workflow, r.steps.to_string(), clock_time(r.started_at), format_duration(r.ended_at.unwrap_or(now) - r.started_at), r.summary.clone().unwrap_or_default()]);
    }
    table(&out)
}

/// `show`: the run, then one row per step.
pub fn run_summary(view: &buffaflow_core::RunView) -> String {
    let r = &view.index;
    let or_dash = |s: &String| if s.is_empty() { "-".to_string() } else { s.clone() };
    let ended = r.ended_at.map_or(String::new(), |e| format!(", ended {} ({})", clock_time(e), format_duration(e - r.started_at)));
    let mut lines = vec![
        format!("{}  {}{}", r.run, r.status, r.summary.as_ref().filter(|s| !s.is_empty()).map_or(String::new(), |s| format!(": {s}"))),
        format!("workflow {}, graph {}, scope {}", or_dash(&r.workflow), or_dash(&r.graph_version), r.scope),
        format!("started {}{ended}, {} journal entries", clock_time(r.started_at), view.last_seq),
        format!("input {}", brief(&view.input, 100)),
    ];
    if let Some(outputs) = &view.outputs {
        lines.push(format!("outputs {}", brief(&Value::Object(outputs.clone()), 100)));
    }
    lines.push(String::new());
    let mut rows = vec![["STEP", "NODE", "STATUS", "ATTEMPTS", "TOOK", "DETAIL"].map(String::from).to_vec()];
    for s in &view.steps {
        let took = match (s.started_at, s.ended_at) {
            (Some(a), Some(b)) => format_duration(b - a),
            _ => String::new(),
        };
        let detail = s.error.clone().unwrap_or_else(|| {
            let wait = s.waiting_on.as_ref().map(|w| buffaflow_core::json::to_value(w));
            wait.map_or(String::new(), |w| format!("waits on {}", describe_wait(&w, s.deadline.flatten())))
        });
        rows.push(vec![s.step.clone(), s.node.clone(), s.status.clone(), if s.attempts > 0 { s.attempts.to_string() } else { String::new() }, took, detail]);
    }
    lines.push(table(&rows));
    lines.join("\n")
}
