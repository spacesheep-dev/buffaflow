//! The engine's contract, as packages/core/src/contract.ts has it: the same JSON shapes, key for key.
//! Values a host owns (a graph, an input, a step's answer) stay `serde_json::Value`, so nothing is lost or reordered.
use crate::util::{Obj, Result};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

/// Values over this many bytes of JSON go to put_blob and the journal keeps a BlobRef.
pub const STORE_INLINE_LIMIT: usize = 16 * 1024;
pub const JOURNAL_FORMAT: u32 = 1;
pub const EVENTS_PAGE_MAX: usize = 5_000;
pub const MAX_JOURNAL_ENTRIES: u64 = 200_000;

/// `null` is a value, not a missing field.
fn some<'de, D: Deserializer<'de>>(d: D) -> std::result::Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}
fn no<T>(v: &Option<T>) -> bool {
    v.is_none()
}
fn not(v: &bool) -> bool {
    !*v
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct BlobRef {
    pub blob: String,
    pub bytes: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeKind {
    Event,
    #[default]
    Action,
    Value,
    Flow,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct PortSpec {
    pub name: String,
    #[serde(default, skip_serializing_if = "not")]
    pub execution: bool,
    #[serde(default, rename = "type", skip_serializing_if = "no")]
    pub ty: Option<String>,
    #[serde(default, skip_serializing_if = "not")]
    pub required: bool,
    #[serde(default, skip_serializing_if = "no")]
    pub description: Option<String>,
}

/// What the engine must know about a node type to walk a graph. Flow types are built into the core.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct NodeTypeInfo {
    pub name: String,
    pub kind: NodeKind,
    #[serde(default)]
    pub inputs: Vec<PortSpec>,
    #[serde(default)]
    pub outputs: Vec<PortSpec>,
    #[serde(default, skip_serializing_if = "no")]
    pub timeout: Option<String>,
    #[serde(default, skip_serializing_if = "no")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "no")]
    pub title: Option<String>,
    #[serde(default, rename = "mayWait", skip_serializing_if = "no")]
    pub may_wait: Option<Value>,
    /// "changes": running it changes something outside the run; "reads": it only reads.
    #[serde(default, skip_serializing_if = "no")]
    pub effect: Option<String>,
    /// Display group, the integration it belongs to ("GitHub", "Linear").
    #[serde(default, skip_serializing_if = "no")]
    pub group: Option<String>,
    /// An event type: a run it starts runs contained.
    #[serde(default, skip_serializing_if = "not")]
    pub contained: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Signal {
    pub id: String,
    pub name: String,
    #[serde(default, deserialize_with = "some", skip_serializing_if = "no")]
    pub payload: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Resume {
    Signal {
        signal: Signal,
    },
    TimedOut {
        #[serde(rename = "timedOut")]
        timed_out: bool,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StepRequest {
    pub run: String,
    pub step: String,
    /// The graph's node, as the graph has it.
    pub node: Value,
    pub input: Obj,
    /// Idempotency key: "<run>/<step>". The same on every attempt and every replay of this step.
    pub key: String,
    pub attempt: u32,
    pub deadline: f64,
    pub scope: String,
    #[serde(default, deserialize_with = "some", skip_serializing_if = "no")]
    pub actor: Option<Value>,
    #[serde(default, skip_serializing_if = "no")]
    pub resume: Option<Resume>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WaitSpec {
    pub on: String,
    #[serde(default, rename = "match", deserialize_with = "some", skip_serializing_if = "no")]
    pub matching: Option<Value>,
    #[serde(default, skip_serializing_if = "no")]
    pub timeout: Option<String>,
    #[serde(default, skip_serializing_if = "no")]
    pub until: Option<f64>,
    #[serde(default, skip_serializing_if = "no")]
    pub job: Option<String>,
}

/// What happens after a step_failed: a retry at a time, the node's "failed" port, a person's answer, or the run fails.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Then {
    Retry {
        #[serde(rename = "retryAt")]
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
        #[serde(rename = "runFails")]
        run_fails: bool,
    },
}

/// One journal entry. Its JSON is journal format 1, keys in the contract's order (the TypeScript core's `entryLine`).
#[derive(Clone, Debug, Serialize)]
pub struct Entry {
    pub seq: u64,
    pub at: f64,
    #[serde(flatten)]
    pub body: Body,
}

/// Read by hand: serde reads an enum tagged inside ("type") by buffering the whole entry, twice under `flatten`, and
/// a replay is all reads. So the tag is taken out first and the rest is read as the variant, with nothing buffered.
impl<'de> Deserialize<'de> for Entry {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        use serde::de::Error;
        let mut all = serde_json::Map::deserialize(d)?;
        let seq = all.remove("seq").and_then(|v| v.as_u64()).ok_or_else(|| D::Error::missing_field("seq"))?;
        let at = all.remove("at").and_then(|v| v.as_f64()).ok_or_else(|| D::Error::missing_field("at"))?;
        let Some(Value::String(tag)) = all.remove("type") else { return Err(D::Error::missing_field("type")) };
        let body = BodyRead::deserialize(Value::Object([(tag, Value::Object(all))].into_iter().collect())).map_err(D::Error::custom)?;
        Ok(Entry { seq, at, body })
    }
}

/// The entry types, once: written with the tag inside (`Body`), read with it outside (`BodyRead`, for `Entry` above).
macro_rules! bodies {
    ($($variants:tt)*) => {
        #[derive(Clone, Debug, Serialize)]
        #[serde(tag = "type", rename_all = "snake_case")]
        pub enum Body { $($variants)* }
        #[derive(Deserialize)]
        #[serde(remote = "Body", rename_all = "snake_case")]
        enum BodyRead { $($variants)* }
    };
}
bodies! {
    RunStarted {
        format: u32,
        run: String,
        scope: String,
        #[serde(default, skip_serializing_if = "no")]
        workflow: Option<String>,
        #[serde(default, deserialize_with = "some", skip_serializing_if = "no")]
        trace: Option<Value>,
        graph: Value,
        input: Value,
        #[serde(default, rename = "startKey", skip_serializing_if = "no")]
        start_key: Option<String>,
        #[serde(default, deserialize_with = "some", skip_serializing_if = "no")]
        actor: Option<Value>,
        #[serde(rename = "nodeTypes")]
        node_types: Obj,
    },
    StepStarted {
        step: String,
        node: String,
        input: Value,
        key: String,
        attempt: u32,
    },
    StepDone {
        step: String,
        outputs: Value,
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
        #[serde(rename = "signalId")]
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
        #[serde(default, deserialize_with = "some", skip_serializing_if = "no")]
        actor: Option<Value>,
    },
    StateSet {
        field: String,
        value: Value,
    },
    RunEnded {
        status: String,
        #[serde(default, skip_serializing_if = "no")]
        reason: Option<String>,
        #[serde(default, skip_serializing_if = "no")]
        outputs: Option<Obj>,
        #[serde(default, skip_serializing_if = "no")]
        code: Option<String>,
    },
}

/// One row per run, kept up to date by the engine after each append.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunIndexRow {
    pub run: String,
    pub scope: String,
    pub workflow: String,
    pub graph_version: String,
    pub status: String,
    pub started_at: f64,
    pub updated_at: f64,
    #[serde(default, skip_serializing_if = "no")]
    pub ended_at: Option<f64>,
    #[serde(default, skip_serializing_if = "no")]
    pub summary: Option<String>,
    pub steps: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListRunsQuery {
    pub scope: Option<String>,
    pub workflow: Option<String>,
    pub status: Option<Vec<String>>,
    pub before: Option<f64>,
    pub limit: Option<f64>,
    pub cursor: Option<String>,
    pub failed_first: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RunsPage {
    pub runs: Vec<RunIndexRow>,
    #[serde(default, skip_serializing_if = "no")]
    pub cursor: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRequest {
    pub scope: String,
    #[serde(default, skip_serializing_if = "no")]
    pub workflow: Option<String>,
    pub graph: Value,
    #[serde(default, skip_serializing_if = "no")]
    pub input: Option<Value>,
    #[serde(default, skip_serializing_if = "no")]
    pub start_key: Option<String>,
    #[serde(default, deserialize_with = "some", skip_serializing_if = "no")]
    pub actor: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Started {
    pub run: String,
    pub existing: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepView {
    pub step: String,
    pub node: String,
    pub status: String,
    pub attempts: u32,
    #[serde(default, skip_serializing_if = "no")]
    pub started_at: Option<f64>,
    #[serde(default, skip_serializing_if = "no")]
    pub ended_at: Option<f64>,
    #[serde(default, skip_serializing_if = "no")]
    pub first_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "no")]
    pub last_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "no")]
    pub waiting_on: Option<WaitSpec>,
    /// Some(None) is `"deadline": null`: waiting, with no deadline.
    #[serde(default, skip_serializing_if = "no")]
    pub deadline: Option<Option<f64>>,
    #[serde(default, skip_serializing_if = "no")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "no")]
    pub items: Option<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunView {
    pub index: RunIndexRow,
    pub graph: Value,
    pub input: Value,
    pub steps: Vec<StepView>,
    #[serde(default, skip_serializing_if = "no")]
    pub outputs: Option<Obj>,
    pub last_seq: u64,
}

/// One thing wrong with a graph, from a check that reports every problem, not only the first.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct GraphProblem {
    #[serde(default, skip_serializing_if = "no")]
    pub node: Option<String>,
    #[serde(default, skip_serializing_if = "no")]
    pub port: Option<String>,
    #[serde(default, skip_serializing_if = "no")]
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
