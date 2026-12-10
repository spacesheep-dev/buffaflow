//! The engine's contract, as packages/core/src/contract.ts has it: the same JSON shapes, key for key.
//! Values a host owns (a graph, an input, a step's answer) stay a `json::Value`, so nothing is lost or reordered.
use crate::json::{self, Error as Wrong, Fields, FromJson, Reader, Taken, ToJson, Value};
use crate::util::{Obj, Result};
use std::borrow::Cow;
use std::rc::Rc;

/// Values over this many bytes of JSON go to put_blob and the journal keeps a BlobRef.
pub const STORE_INLINE_LIMIT: usize = 16 * 1024;
pub const JOURNAL_FORMAT: u32 = 1;
pub const EVENTS_PAGE_MAX: usize = 5_000;
pub const MAX_JOURNAL_ENTRIES: u64 = 200_000;

/// `null` is a value, not a missing field.

#[derive(Clone, Debug, PartialEq)]
pub struct BlobRef {
    pub blob: String,
    pub bytes: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum NodeKind {
    Event,
    #[default]
    Action,
    Value,
    Flow,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PortSpec {
    pub name: String,
    pub execution: bool,
    pub ty: Option<String>,
    pub required: bool,
    pub description: Option<String>,
    /// Values the editor offers in a picker for this input (a host's sessions, say); the field still takes typed text, a {{ ref }} or a wire.
    pub choices: Option<Vec<PortChoice>>,
    /// A message-typed port's fields, from its proto (protos.rs): what the editor opens it into.
    pub fields: Option<Vec<PortSpec>>,
    /// The node's own setting, not a port: a typed or picked value, never a wire (a value node's own value).
    pub setting: bool,
    /// What the step uses when this input is left empty, declared so nothing a node does is hidden: the editor shows its
    /// label in the empty field, greyed. A required input has none.
    pub default: Option<PortDefault>,
    /// A record port's fields while the node's input `for.port` holds `for.value` (a record under a picked collection),
    /// as PortChoice.for: the editor offers them as {{ }} paths. The port's type is unchanged, so the check is too.
    pub fields_for: Option<Vec<PortFieldsFor>>,
}

/// A port's fields while an input of the node holds a value (PortSpec.fields_for).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PortFieldsFor {
    pub for_: PortChoiceFor,
    pub fields: Vec<PortSpec>,
}

/// An input's declared default (PortSpec.default).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PortDefault {
    /// What the panel shows, in a person's words: "you", "primary", "first connected (Tavily)".
    pub label: String,
    /// The value the step uses, when it's a fixed one. None: worked out at run time (the maker).
    pub value: Option<Value>,
}

/// One value a port's picker offers. `at`: when it was last active, in ms; shown as "5 min ago".
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PortChoice {
    pub value: String,
    pub label: String,
    pub detail: Option<String>,
    pub at: Option<f64>,
    /// Offered only while the node's input `port` holds `value` (a space's collections, under that space). Unset: always.
    pub for_: Option<PortChoiceFor>,
}

/// The input a choice depends on, and the value it must hold.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PortChoiceFor {
    pub port: String,
    pub value: String,
}

/// What the engine must know about a node type to walk a graph. Flow types are built into the core.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct NodeTypeInfo {
    pub name: String,
    pub kind: NodeKind,
    pub inputs: Vec<PortSpec>,
    pub outputs: Vec<PortSpec>,
    pub timeout: Option<String>,
    pub version: Option<String>,
    pub title: Option<String>,
    /// One line on what it does, for the add-node list.
    pub description: Option<String>,
    pub may_wait: Option<Value>,
    /// "changes": running it changes something outside the run; "reads": it only reads.
    pub effect: Option<String>,
    /// Display group, the integration it belongs to ("GitHub", "Linear").
    pub group: Option<String>,
    /// Display section, the level above `group` ("Core", "Integrations", "Flow"). The host decides both and their order.
    pub section: Option<String>,
    /// An event type: a run it starts runs contained.
    pub contained: bool,
    /// A resource's value node (protos.rs): the engine fills its output, the resource's full name, from its inputs.
    pub resource: Option<Resource>,
}

/// A resource as `(google.api.resource)` says it: its type ("acme.dev/Column") and its name's pattern
/// ("boards/{board}/columns/{column}").
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Resource {
    pub ty: String,
    pub pattern: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Signal {
    pub id: String,
    pub name: String,
    pub payload: Option<Value>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Resume {
    Signal {
        signal: Signal,
    },
    TimedOut {
        timed_out: bool,
    },
}

#[derive(Clone, Debug)]
pub struct StepRequest {
    pub run: String,
    pub step: String,
    /// The graph's node, as the graph has it.
    pub node: Rc<Value>,
    pub input: Obj,
    /// Idempotency key: "<run>/<step>". The same on every attempt and every replay of this step.
    pub key: String,
    pub attempt: u32,
    pub deadline: f64,
    pub scope: String,
    pub actor: Option<Value>,
    pub resume: Option<Resume>,
    /// The run's trace context, when it has one: a host makes its step's span a child of it.
    pub trace: Option<Value>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct WaitSpec {
    pub on: String,
    pub matching: Option<Value>,
    pub timeout: Option<String>,
    pub until: Option<f64>,
    pub job: Option<String>,
}

/// What happens after a step_failed: a retry at a time, the node's "failed" port, a person's answer, or the run fails.
#[derive(Clone, Debug, PartialEq)]
pub enum Then {
    Retry {
        retry_at: f64,
    },
    Port {
        port: String,
        next: Vec<String>,
    },
    Ask {
        ask: bool,
    },
    RunFails {
        run_fails: bool,
    },
}

/// One journal entry. Its JSON is journal format 1, keys in the contract's order (the TypeScript core's `entryLine`).
#[derive(Clone, Debug)]
pub struct Entry {
    pub seq: u64,
    pub at: f64,
    pub body: Body,
}
impl Entry {
    /// Its JSON: seq and at, then the type and its fields. The two types a journal is mostly made of are written here.
    /// The two entries a journal is mostly made of are written field by field.
    pub fn line(&self) -> String {
        use crate::util::{write_json, write_text};
        let mut out = Vec::with_capacity(192);
        out.extend_from_slice(b"{\"seq\":");
        write_json(&self.seq, &mut out);
        out.extend_from_slice(b",\"at\":");
        write_json(&self.at, &mut out);
        let field = |out: &mut Vec<u8>, name: &str, text: &str| {
            out.extend_from_slice(name.as_bytes());
            write_text(text, out);
        };
        match &self.body {
            Body::StepStarted { step, node, input, key, attempt } => {
                field(&mut out, ",\"type\":\"step_started\",\"step\":", step);
                field(&mut out, ",\"node\":", node);
                out.extend_from_slice(b",\"input\":");
                write_json(input, &mut out);
                field(&mut out, ",\"key\":", key);
                out.extend_from_slice(b",\"attempt\":");
                write_json(attempt, &mut out);
                out.push(b'}');
            }
            Body::StepDone { step, outputs, port, next } => {
                field(&mut out, ",\"type\":\"step_done\",\"step\":", step);
                out.extend_from_slice(b",\"outputs\":");
                write_json(outputs, &mut out);
                field(&mut out, ",\"port\":", port);
                out.extend_from_slice(b",\"next\":[");
                for (i, id) in next.iter().enumerate() {
                    if i > 0 {
                        out.push(b',');
                    }
                    write_text(id, &mut out);
                }
                out.extend_from_slice(b"]}");
            }
            body => {
                out.extend_from_slice(b",\"type\":\"");
                out.extend_from_slice(body.type_name().as_bytes());
                out.push(b'"');
                body.write_fields(&mut Fields::more(&mut out));
                out.push(b'}');
            }
        }
        let line = String::from_utf8(out).expect("utf8");
        line
    }
}

/// A text read from a journal line: the line's own bytes, unless it was written with escapes.
#[derive(Debug)]
pub struct Text<'a>(pub Cow<'a, str>);
impl AsRef<str> for Text<'_> {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

/// An entry read from its JSON line, for a replay. A long journal is nearly all step_started and step_done: those keep
/// their texts in the line and leave out what the state never reads (a step_started's node and key). The rest are
/// read whole.
pub struct Line<'a> {
    pub seq: u64,
    pub at: f64,
    pub body: LineBody<'a>,
}
pub enum LineBody<'a> {
    StepStarted(StartedLine<'a>),
    StepDone(DoneLine<'a>),
    Other(Body),
}
pub struct StartedLine<'a> {
    pub step: Text<'a>,
    pub input: Rc<Value>,
    pub attempt: u32,
}
pub struct DoneLine<'a> {
    pub step: Text<'a>,
    pub outputs: Rc<Value>,
    pub port: Text<'a>,
    pub next: Vec<Text<'a>>,
}
impl<'a> Line<'a> {
    /// A replay is all reads, so a line as the engine writes it (seq, at, type, then the type's fields, with nothing
    /// between) is read straight off, field by field. Any other line (keys in another order, white space, another
    /// entry type) is read whole as a value and then taken apart.
    pub fn parse(line: &'a str) -> json::Result<Line<'a>> {
        if let Some(read) = Line::as_written(line) {
            return Ok(read);
        }
        let Entry { seq, at, body } = json::from_str(line)?;
        Ok(Line { seq, at, body: LineBody::Other(body) })
    }
    fn as_written(line: &'a str) -> Option<Line<'a>> {
        let mut r = Reader::new(line);
        let after = |r: &mut Reader<'a>, bytes: &[u8]| r.eat_all(bytes).then_some(());
        after(&mut r, b"{\"seq\":")?;
        let seq = r.whole().ok()?;
        after(&mut r, b",\"at\":")?;
        let at = r.number().ok()?;
        let body = if r.eat_all(b",\"type\":\"step_started\",\"step\":") {
            let step = Text(r.string().ok()?);
            after(&mut r, b",\"node\":")?;
            r.string().ok()?;
            after(&mut r, b",\"input\":")?;
            let input = Rc::new(r.value().ok()?);
            after(&mut r, b",\"key\":")?;
            r.string().ok()?;
            after(&mut r, b",\"attempt\":")?;
            let attempt = u32::try_from(r.whole().ok()?).ok()?;
            LineBody::StepStarted(StartedLine { step, input, attempt })
        } else if r.eat_all(b",\"type\":\"step_done\",\"step\":") {
            let step = Text(r.string().ok()?);
            after(&mut r, b",\"outputs\":")?;
            let outputs = Rc::new(r.value().ok()?);
            after(&mut r, b",\"port\":")?;
            let port = Text(r.string().ok()?);
            after(&mut r, b",\"next\":[")?;
            let mut next = Vec::new();
            if !r.eat_all(b"]") {
                loop {
                    next.push(Text(r.string().ok()?));
                    if r.eat_all(b"]") {
                        break;
                    }
                    after(&mut r, b",")?;
                }
            }
            LineBody::StepDone(DoneLine { step, outputs, port, next })
        } else {
            return None;
        };
        after(&mut r, b"}")?;
        r.end().ok()?;
        Some(Line { seq, at, body })
    }
}

impl ToJson for Entry {
    fn write_json(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(self.line().as_bytes());
    }
}
impl FromJson for Entry {
    fn from_value(v: Value) -> json::Result<Entry> {
        let mut t = Taken::of(v, "a journal entry")?;
        let (seq, at, tag): (u64, f64, String) = (t.need("seq")?, t.need("at")?, t.need("type")?);
        Ok(Entry { seq, at, body: Body::read(&tag, &mut t)? })
    }
}

/// The entry types. An entry's JSON has the type's name as "type", after seq and at, then the type's fields.
#[derive(Clone, Debug)]
pub enum Body {
    RunStarted {
        format: u32,
        run: String,
        scope: String,
        workflow: Option<String>,
        trace: Option<Value>,
        graph: Rc<Value>,
        input: Value,
        start_key: Option<String>,
        actor: Option<Value>,
        node_types: Obj,
    },
    StepStarted {
        step: String,
        node: String,
        input: Rc<Value>,
        key: String,
        attempt: u32,
    },
    StepDone {
        step: String,
        outputs: Rc<Value>,
        port: String,
        next: Vec<String>,
    },
    StepWaiting {
        step: String,
        wait: WaitSpec,
        deadline: Option<f64>,
    },
    StepFailed {
        step: String,
        attempt: u32,
        message: String,
        then: Then,
    },
    SignalReceived {
        signal: Signal,
    },
    SignalTaken {
        signal_id: String,
        step: String,
    },
    StepTimedOut {
        step: String,
        port: Option<String>,
        next: Vec<String>,
    },
    JobCancelRequested {
        step: String,
        job: String,
    },
    StepReset {
        step: String,
        by: String,
        actor: Option<Value>,
    },
    StateSet {
        field: String,
        value: Value,
    },
    RunEnded {
        status: String,
        reason: Option<String>,
        outputs: Option<Obj>,
        code: Option<String>,
    },
}

/// One row per run, kept up to date by the engine after each append.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RunIndexRow {
    pub run: String,
    pub scope: String,
    pub workflow: String,
    pub graph_version: String,
    pub status: String,
    pub started_at: f64,
    pub updated_at: f64,
    pub ended_at: Option<f64>,
    pub summary: Option<String>,
    /// While it waits: the soonest deadline (ms) among the steps it waits on. None: it isn't waiting, or none of
    /// those steps has a deadline.
    pub deadline: Option<f64>,
    /// While it waits: what it waits on. Of several waiting steps, the first of answer, event, job, time, so a run
    /// with a question open lists among the questions. None: it isn't waiting.
    pub waiting_on: Option<String>,
    pub steps: u64,
}

#[derive(Clone, Debug, Default)]
pub struct ListRunsQuery {
    pub scope: Option<String>,
    pub workflow: Option<String>,
    pub status: Option<Vec<String>>,
    pub before: Option<f64>,
    pub limit: Option<f64>,
    pub cursor: Option<String>,
    pub failed_first: bool,
    /// "waiting": only waiting runs, in the order a person works through them: questions, then events, jobs and
    /// timers (a row that doesn't say what it waits on comes last); in each the soonest deadline, then the ones with
    /// none by longest wait (oldest updated_at). Paged with `cursor` as usual. `status`, `before` and `failed_first`
    /// are refused with it.
    pub order: Option<String>,
    /// With order "waiting": only runs waiting on one of these.
    pub waiting_on: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default)]
pub struct RunsPage {
    pub runs: Vec<RunIndexRow>,
    pub cursor: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct StartRequest {
    pub scope: String,
    pub workflow: Option<String>,
    pub graph: Value,
    pub input: Option<Value>,
    pub start_key: Option<String>,
    pub actor: Option<Value>,
    /// The run's W3C trace context ({traceparent, tracestate?}), written in run_started as given.
    pub trace: Option<Value>,
}

#[derive(Clone, Debug)]
pub struct Started {
    pub run: String,
    pub existing: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct StepView {
    pub step: String,
    pub node: String,
    pub status: String,
    pub attempts: u32,
    pub started_at: Option<f64>,
    pub ended_at: Option<f64>,
    pub first_seq: Option<u64>,
    pub last_seq: Option<u64>,
    pub waiting_on: Option<WaitSpec>,
    /// Some(None) is `"deadline": null`: waiting, with no deadline.
    pub deadline: Option<Option<f64>>,
    pub error: Option<String>,
    pub items: Option<usize>,
}

#[derive(Clone, Debug)]
pub struct RunView {
    pub index: RunIndexRow,
    pub graph: Value,
    pub input: Value,
    pub steps: Vec<StepView>,
    pub outputs: Option<Obj>,
    pub last_seq: u64,
}

/// One thing wrong with a graph, from a check that reports every problem, not only the first.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct GraphProblem {
    pub node: Option<String>,
    pub port: Option<String>,
    pub wire: Option<String>,
    pub message: String,
    pub severity: String,
}

// ---------- what the engine is handed: all of its I/O ----------

pub trait Store {
    /// Append entries atomically; they are numbered from expect_seq + 1 already. `Error::JournalConflict` when the
    /// journal's last seq isn't expect_seq. Returns the last seq written.
    fn append(&self, run: &str, entries: &[Entry], expect_seq: u64) -> Result<u64>;
    /// Entries with seq > after_seq, in order.
    fn read(&self, run: &str, after_seq: u64, limit: Option<usize>) -> Result<Vec<Entry>>;
    /// For a store that holds entries as their JSON lines: the lines `read` would give, one call of `each` per line,
    /// stopping at its first error. A replay then reads them without building each entry. Ok(false): not kept as
    /// lines here, use `read`.
    fn read_lines(&self, _run: &str, _after_seq: u64, _limit: usize, _each: &mut dyn FnMut(&str) -> Result<()>) -> Result<bool> {
        Ok(false)
    }
    /// 0 for no journal.
    fn last_seq(&self, run: &str) -> Result<u64>;
    fn put_index(&self, row: &RunIndexRow) -> Result<()>;
    fn get_index(&self, run: &str) -> Result<Option<RunIndexRow>>;
    fn list_runs(&self, q: &ListRunsQuery) -> Result<RunsPage>;
    /// One run per start key per scope: returns the run that holds the key (this one if it was free).
    fn claim_start_key(&self, scope: &str, start_key: &str, run: &str) -> Result<String>;
    /// Content-addressed: same bytes, same ref.
    fn put_blob(&self, data: &[u8]) -> Result<BlobRef>;
    fn get_blob(&self, r: &BlobRef) -> Result<Vec<u8>>;
    fn get_shared_state(&self, scope: &str, workflow: &str) -> Result<Obj>;
    fn set_shared_state(&self, scope: &str, workflow: &str, field: &str, value: &Value) -> Result<()>;
}

pub trait Clock {
    /// ms since epoch.
    fn now(&self) -> f64;
}

/// One wake-up per run: scheduling again replaces it.
pub trait Timer {
    fn wake_at(&self, run: &str, at: f64) -> Result<()>;
    fn clear(&self, run: &str) -> Result<()>;
}

/// Per scope: at most so many steps of a node type at once, so many starts a minute.
pub trait Limiter {
    /// Ok: a slot, given back with `release`. Err: the time to try again.
    fn acquire(&self, scope: &str, node_type: &str) -> std::result::Result<(), f64>;
    fn release(&self, scope: &str, node_type: &str);
    /// True: this limiter can't answer inside a call (it is another process, asked with an await). The engine then
    /// never calls `acquire` for the type: it works its transaction out as if each slot were given, writes nothing,
    /// and the call ends with `Error::Parked`. The caller gets the slots (`Engine::asked`) and says what it got
    /// (`Engine::grant`). `release` is still called for every slot given back.
    fn asks(&self, _scope: &str, _node_type: &str) -> bool {
        false
    }
}

pub trait Ids {
    fn run(&self) -> String;
}

pub trait Host {
    /// The registry. None: an unknown type, and the run fails at start with its name.
    fn node_type(&self, name: &str) -> Option<NodeTypeInfo>;
    /// Run one non-flow node. Some(result): a StepResult as JSON (`{"done": …}`, `{"wait": …}`, `{"failed": …}`).
    /// None: the answer comes later, through `Engine::answer(run, step, run_seq, result)`.
    fn run_step(&self, req: &StepRequest, run_seq: u64) -> Option<Value>;
    /// Called on cancel for every step parked on a job. Best effort.
    fn cancel_job(&self, _run: &str, _step: &str, _job: &str, _key: &str) {}
}

// ---------- the contract's JSON, by hand: the shapes above, key for key ----------

/// A struct's JSON said once: each of its fields, how it is written and read, and its key.
///   need   always written; reading, it must be there
///   list   always written; reading, one that isn't there is the type's default (an empty list, false)
///   flag   written when true; false when it isn't there
///   maybe  written when there is one; reading, one that isn't there or is null is None
///   any    as maybe, but null is a value: Some(null)
///   null   None is written as null; read as maybe
macro_rules! codec {
    ($ty:ident, $what:literal, { $($field:ident: $kind:ident $key:literal),* $(,)? }) => {
        impl ToJson for $ty {
            fn write_json(&self, out: &mut Vec<u8>) {
                let mut f = Fields::new(out);
                $(codec!(@write $kind f, $key, self.$field);)*
                f.end();
            }
        }
        impl FromJson for $ty {
            fn from_value(v: Value) -> json::Result<$ty> {
                let mut t = Taken::of(v, $what)?;
                Ok($ty { $($field: codec!(@read $kind t, $key)),* })
            }
        }
    };
    (@write flag $f:ident, $key:literal, $v:expr) => { $f.flag($key, $v) };
    (@write maybe $f:ident, $key:literal, $v:expr) => { $f.some($key, &$v) };
    (@write any $f:ident, $key:literal, $v:expr) => { $f.some($key, &$v) };
    (@write $kind:ident $f:ident, $key:literal, $v:expr) => { $f.field($key, &$v) };
    (@read need $t:ident, $key:literal) => { $t.need($key)? };
    (@read any $t:ident, $key:literal) => { $t.any($key) };
    (@read flag $t:ident, $key:literal) => { $t.or_default($key)? };
    (@read list $t:ident, $key:literal) => { $t.or_default($key)? };
    (@read $kind:ident $t:ident, $key:literal) => { $t.maybe($key)? };
}

codec!(BlobRef, "a blob ref", { blob: need "blob", bytes: need "bytes" });

impl NodeKind {
    pub fn name(&self) -> &'static str {
        match self {
            NodeKind::Event => "event",
            NodeKind::Action => "action",
            NodeKind::Value => "value",
            NodeKind::Flow => "flow",
        }
    }
}
impl ToJson for NodeKind {
    fn write_json(&self, out: &mut Vec<u8>) {
        self.name().write_json(out)
    }
}
impl FromJson for NodeKind {
    fn from_value(v: Value) -> json::Result<NodeKind> {
        match v.as_str() {
            Some("event") => Ok(NodeKind::Event),
            Some("action") => Ok(NodeKind::Action),
            Some("value") => Ok(NodeKind::Value),
            Some("flow") => Ok(NodeKind::Flow),
            Some(other) => Err(Wrong(format!("unknown variant `{other}`, expected one of `event`, `action`, `value`, `flow`"))),
            None => Err(Wrong::wrong(&v, "a node kind")),
        }
    }
}

codec!(PortSpec, "a port", { name: need "name", execution: flag "execution", ty: maybe "type", required: flag "required", description: maybe "description", choices: maybe "choices", fields: maybe "fields", setting: flag "setting", default: maybe "default", fields_for: maybe "fieldsFor" });
codec!(PortFieldsFor, "a port's fields for a value", { for_: need "for", fields: list "fields" });
codec!(PortDefault, "a port's default", { label: need "label", value: any "value" });
codec!(PortChoice, "a choice", { value: need "value", label: need "label", detail: maybe "detail", at: maybe "at", for_: maybe "for" });
codec!(PortChoiceFor, "what a choice is for", { port: need "port", value: need "value" });
codec!(NodeTypeInfo, "a node type", {
    name: need "name", kind: need "kind", inputs: list "inputs", outputs: list "outputs", timeout: maybe "timeout", version: maybe "version",
    title: maybe "title", description: maybe "description", may_wait: maybe "mayWait", effect: maybe "effect", group: maybe "group", section: maybe "section", contained: flag "contained",
    resource: maybe "resource",
});
codec!(Resource, "a resource", { ty: need "type", pattern: need "pattern" });

codec!(Signal, "a signal", { id: need "id", name: need "name", payload: any "payload" });
impl ToJson for Resume {
    fn write_json(&self, out: &mut Vec<u8>) {
        match self {
            Resume::Signal { signal } => Fields::new(out).field("signal", signal).end(),
            Resume::TimedOut { timed_out } => Fields::new(out).field("timedOut", timed_out).end(),
        }
    }
}
impl FromJson for Resume {
    fn from_value(v: Value) -> json::Result<Resume> {
        let mut t = Taken::of(v, "a resume")?;
        if let Ok(signal) = t.need("signal") {
            return Ok(Resume::Signal { signal });
        }
        t.need("timedOut").map(|timed_out| Resume::TimedOut { timed_out }).map_err(|_| Wrong("data did not match any variant of untagged enum Resume".into()))
    }
}
codec!(StepRequest, "a step request", {
    run: need "run", step: need "step", node: need "node", input: need "input", key: need "key", attempt: need "attempt",
    deadline: need "deadline", scope: need "scope", actor: any "actor", resume: maybe "resume", trace: any "trace",
});
codec!(WaitSpec, "a wait", { on: need "on", matching: any "match", timeout: maybe "timeout", until: maybe "until", job: maybe "job" });
impl ToJson for Then {
    fn write_json(&self, out: &mut Vec<u8>) {
        match self {
            Then::Retry { retry_at } => Fields::new(out).field("retryAt", retry_at).end(),
            Then::Port { port, next } => Fields::new(out).field("port", port).field("next", next).end(),
            Then::Ask { ask } => Fields::new(out).field("ask", ask).end(),
            Then::RunFails { run_fails } => Fields::new(out).field("runFails", run_fails).end(),
        }
    }
}
impl FromJson for Then {
    /// The first shape that fits, in the order the enum lists them.
    fn from_value(v: Value) -> json::Result<Then> {
        let mut t = Taken::of(v, "what a failed step does next")?;
        if let Some(retry_at) = t.0.get("retryAt").and_then(Value::as_f64) {
            return Ok(Then::Retry { retry_at });
        }
        if t.0.get("port").is_some_and(Value::is_string) && t.0.get("next").is_some_and(|n| n.as_array().is_some_and(|n| n.iter().all(Value::is_string))) {
            return Ok(Then::Port { port: t.need("port")?, next: t.need("next")? });
        }
        if let Some(ask) = t.0.get("ask").and_then(Value::as_bool) {
            return Ok(Then::Ask { ask });
        }
        match t.0.get("runFails").and_then(Value::as_bool) {
            Some(run_fails) => Ok(Then::RunFails { run_fails }),
            None => Err(Wrong("data did not match any variant of untagged enum Then".into())),
        }
    }
}

impl Body {
    /// The entry's "type".
    pub fn type_name(&self) -> &'static str {
        match self {
            Body::RunStarted { .. } => "run_started",
            Body::StepStarted { .. } => "step_started",
            Body::StepDone { .. } => "step_done",
            Body::StepWaiting { .. } => "step_waiting",
            Body::StepFailed { .. } => "step_failed",
            Body::SignalReceived { .. } => "signal_received",
            Body::SignalTaken { .. } => "signal_taken",
            Body::StepTimedOut { .. } => "step_timed_out",
            Body::JobCancelRequested { .. } => "job_cancel_requested",
            Body::StepReset { .. } => "step_reset",
            Body::StateSet { .. } => "state_set",
            Body::RunEnded { .. } => "run_ended",
        }
    }
    /// The type's fields, after "type", in the contract's order.
    fn write_fields(&self, f: &mut Fields) {
        match self {
            Body::RunStarted { format, run, scope, workflow, trace, graph, input, start_key, actor, node_types } => {
                f.field("format", format).field("run", run).field("scope", scope).some("workflow", workflow).some("trace", trace).field("graph", graph).field("input", input).some("startKey", start_key).some("actor", actor).field("nodeTypes", node_types);
            }
            Body::StepStarted { step, node, input, key, attempt } => {
                f.field("step", step).field("node", node).field("input", input).field("key", key).field("attempt", attempt);
            }
            Body::StepDone { step, outputs, port, next } => {
                f.field("step", step).field("outputs", outputs).field("port", port).field("next", next);
            }
            Body::StepWaiting { step, wait, deadline } => {
                f.field("step", step).field("wait", wait).field("deadline", deadline);
            }
            Body::StepFailed { step, attempt, message, then } => {
                f.field("step", step).field("attempt", attempt).field("message", message).field("then", then);
            }
            Body::SignalReceived { signal } => {
                f.field("signal", signal);
            }
            Body::SignalTaken { signal_id, step } => {
                f.field("signalId", signal_id).field("step", step);
            }
            Body::StepTimedOut { step, port, next } => {
                f.field("step", step).field("port", port).field("next", next);
            }
            Body::JobCancelRequested { step, job } => {
                f.field("step", step).field("job", job);
            }
            Body::StepReset { step, by, actor } => {
                f.field("step", step).field("by", by).some("actor", actor);
            }
            Body::StateSet { field, value } => {
                f.field("field", field).field("value", value);
            }
            Body::RunEnded { status, reason, outputs, code } => {
                f.field("status", status).some("reason", reason).some("outputs", outputs).some("code", code);
            }
        }
    }
    /// An entry's fields as its type.
    fn read(tag: &str, t: &mut Taken) -> json::Result<Body> {
        Ok(match tag {
            "run_started" => Body::RunStarted {
                format: t.need("format")?,
                run: t.need("run")?,
                scope: t.need("scope")?,
                workflow: t.maybe("workflow")?,
                trace: t.any("trace"),
                graph: t.need("graph")?,
                input: t.need("input")?,
                start_key: t.maybe("startKey")?,
                actor: t.any("actor"),
                node_types: t.need("nodeTypes")?,
            },
            "step_started" => Body::StepStarted { step: t.need("step")?, node: t.need("node")?, input: t.need("input")?, key: t.need("key")?, attempt: t.need("attempt")? },
            "step_done" => Body::StepDone { step: t.need("step")?, outputs: t.need("outputs")?, port: t.need("port")?, next: t.need("next")? },
            "step_waiting" => Body::StepWaiting { step: t.need("step")?, wait: t.need("wait")?, deadline: t.maybe("deadline")? },
            "step_failed" => Body::StepFailed { step: t.need("step")?, attempt: t.need("attempt")?, message: t.need("message")?, then: t.need("then")? },
            "signal_received" => Body::SignalReceived { signal: t.need("signal")? },
            "signal_taken" => Body::SignalTaken { signal_id: t.need("signalId")?, step: t.need("step")? },
            "step_timed_out" => Body::StepTimedOut { step: t.need("step")?, port: t.maybe("port")?, next: t.need("next")? },
            "job_cancel_requested" => Body::JobCancelRequested { step: t.need("step")?, job: t.need("job")? },
            "step_reset" => Body::StepReset { step: t.need("step")?, by: t.need("by")?, actor: t.any("actor") },
            "state_set" => Body::StateSet { field: t.need("field")?, value: t.need("value")? },
            "run_ended" => Body::RunEnded { status: t.need("status")?, reason: t.maybe("reason")?, outputs: t.maybe("outputs")?, code: t.maybe("code")? },
            other => return Err(Wrong(format!("unknown variant `{other}`: not an entry type"))),
        })
    }
}

codec!(RunIndexRow, "a run's index row", {
    run: need "run", scope: need "scope", workflow: need "workflow", graph_version: need "graphVersion", status: need "status", started_at: need "startedAt",
    updated_at: need "updatedAt", ended_at: maybe "endedAt", summary: maybe "summary", deadline: maybe "deadline", waiting_on: maybe "waitingOn", steps: need "steps",
});
codec!(ListRunsQuery, "a runs query", {
    scope: null "scope", workflow: null "workflow", status: null "status", before: null "before", limit: null "limit", cursor: null "cursor",
    failed_first: list "failedFirst", order: maybe "order", waiting_on: maybe "waitingOn",
});
codec!(RunsPage, "a page of runs", { runs: need "runs", cursor: maybe "cursor" });
codec!(StartRequest, "a start request", { scope: need "scope", workflow: maybe "workflow", graph: need "graph", input: maybe "input", start_key: maybe "startKey", actor: any "actor", trace: any "trace" });
codec!(Started, "a started run", { run: need "run", existing: need "existing" });
impl ToJson for StepView {
    fn write_json(&self, out: &mut Vec<u8>) {
        Fields::new(out)
            .field("step", &self.step)
            .field("node", &self.node)
            .field("status", &self.status)
            .field("attempts", &self.attempts)
            .some("startedAt", &self.started_at)
            .some("endedAt", &self.ended_at)
            .some("firstSeq", &self.first_seq)
            .some("lastSeq", &self.last_seq)
            .some("waitingOn", &self.waiting_on)
            .some("deadline", &self.deadline)
            .some("error", &self.error)
            .some("items", &self.items)
            .end();
    }
}
impl FromJson for StepView {
    fn from_value(v: Value) -> json::Result<StepView> {
        let mut t = Taken::of(v, "a step")?;
        Ok(StepView {
            step: t.need("step")?,
            node: t.need("node")?,
            status: t.need("status")?,
            attempts: t.need("attempts")?,
            started_at: t.maybe("startedAt")?,
            ended_at: t.maybe("endedAt")?,
            first_seq: t.maybe("firstSeq")?,
            last_seq: t.maybe("lastSeq")?,
            waiting_on: t.maybe("waitingOn")?,
            // There with null: a wait with no deadline. Not there: no wait.
            deadline: match t.any("deadline") {
                None => None,
                Some(Value::Null) => Some(None),
                Some(at) => Some(Some(f64::from_value(at)?)),
            },
            error: t.maybe("error")?,
            items: t.maybe("items")?,
        })
    }
}
codec!(RunView, "a run", { index: need "index", graph: need "graph", input: need "input", steps: need "steps", outputs: maybe "outputs", last_seq: need "lastSeq" });
codec!(GraphProblem, "a problem", { node: maybe "node", port: maybe "port", wire: maybe "wire", message: need "message", severity: need "severity" });

impl Resource {
    /// Its pattern's variables, in order: "boards/{board}/columns/{column}" → board, column. The last is its own.
    pub fn vars(&self) -> Vec<&str> {
        self.pattern.split('/').filter_map(|s| s.strip_prefix('{')?.strip_suffix('}')).collect()
    }
    /// A full name's variables, when it fits the pattern: "boards/b1/columns/todo" → board b1, column todo.
    pub fn parse<'a>(&self, name: &'a str) -> Option<Vec<(&str, &'a str)>> {
        let (pattern, name) = (self.pattern.split('/').collect::<Vec<_>>(), name.split('/').collect::<Vec<_>>());
        if pattern.len() != name.len() {
            return None;
        }
        let mut vars = vec![];
        for (p, n) in pattern.iter().zip(&name) {
            match p.strip_prefix('{').and_then(|p| p.strip_suffix('}')) {
                Some(var) if !n.is_empty() => vars.push((var, *n)),
                None if p == n => {}
                _ => return None,
            }
        }
        Some(vars)
    }
    /// The full name from its variables' values. None: one is missing.
    pub fn fill(&self, value: impl Fn(&str) -> Option<String>) -> Option<String> {
        let parts = self.pattern.split('/').map(|p| match p.strip_prefix('{').and_then(|p| p.strip_suffix('}')) {
            Some(var) => value(var).filter(|v| !v.is_empty() && !v.contains('/')),
            None => Some(p.to_string()),
        });
        parts.collect::<Option<Vec<_>>>().map(|p| p.join("/"))
    }
    /// The full name a value node of it makes from its inputs: its own (an id, or already the full name) under its
    /// parents (each an id or a full name). Err: what's missing, in words.
    pub fn name_from(&self, input: &Value) -> std::result::Result<String, String> {
        let vars = self.vars();
        let Some((own, parents)) = vars.split_last() else { return Err(format!("{} has no variables", self.pattern)) };
        let text = |var: &str| input.get(json_name(var).as_str()).and_then(Value::as_str).filter(|v| !v.is_empty());
        let Some(given) = text(own) else { return Err(format!("no {own} given")) };
        if self.parse(given).is_some() {
            return Ok(given.to_string());
        }
        let mut values: Vec<(String, String)> = vec![];
        for var in parents {
            let Some(v) = text(var) else { continue };
            match self.up_to(var).parse(v) {
                // a parent's full name has every variable above it
                Some(all) => values.extend(all.into_iter().map(|(k, v)| (k.to_string(), v.to_string()))),
                None => values.push((var.to_string(), v.to_string())),
            }
        }
        values.push((own.to_string(), given.to_string()));
        let value = |var: &str| values.iter().rev().find(|(k, _)| k == var).map(|(_, v)| v.clone());
        self.fill(value).ok_or_else(|| match vars.iter().find(|v| value(v).is_none()) {
            Some(v) => format!("a {own} needs its {v}"),
            None => format!("{given} isn't a {own} name ({})", self.pattern),
        })
    }
    /// The part of its pattern up to and including this variable: "boards/{board}", a parent's.
    pub fn up_to(&self, var: &str) -> Resource {
        let end = self.pattern.find(&format!("{{{var}}}")).map_or(self.pattern.len(), |i| i + var.len() + 2);
        Resource { ty: String::new(), pattern: self.pattern[..end].to_string() }
    }
}

/// A port's name for a pattern variable, as Connect's JSON names a field: "pull_request" → "pullRequest".
pub fn json_name(var: &str) -> String {
    let mut words = var.split('_');
    let first = words.next().unwrap_or("").to_string();
    words.fold(first, |out, w| out + &w[..w.len().min(1)].to_ascii_uppercase() + w.get(1..).unwrap_or(""))
}
