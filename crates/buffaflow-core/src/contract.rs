//! The engine's contract, as packages/core/src/contract.ts has it: the same JSON shapes, key for key.
//! Values a host owns (a graph, an input, a step's answer) stay `serde_json::Value`, so nothing is lost or reordered.
use crate::util::{Obj, Result};
use serde::de::{DeserializeSeed, EnumAccess, MapAccess, VariantAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::borrow::Cow;
use std::rc::Rc;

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
    /// Values the editor offers in a picker for this input (a host's sessions, say); the field still takes typed text, a {{ ref }} or a wire.
    #[serde(default, skip_serializing_if = "no")]
    pub choices: Option<Vec<PortChoice>>,
}

/// One value a port's picker offers. `at`: when it was last active, in ms; shown as "5 min ago".
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct PortChoice {
    pub value: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "no")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "no")]
    pub at: Option<f64>,
    /// Offered only while the node's input `port` holds `value` (a space's collections, under that space). Unset: always.
    #[serde(default, rename = "for", skip_serializing_if = "no")]
    pub for_: Option<PortChoiceFor>,
}

/// The input a choice depends on, and the value it must hold.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct PortChoiceFor {
    pub port: String,
    pub value: String,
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
    pub node: Rc<Value>,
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
    /// The run's trace context, when it has one: a host makes its step's span a child of it.
    #[serde(default, deserialize_with = "some", skip_serializing_if = "no")]
    pub trace: Option<Value>,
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
impl Entry {
    /// Its JSON, as `to_json` writes it, without going through serde's `flatten`: seq and at, then the body's fields.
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
                let at = out.len(); // the body's "{" lands here, and becomes the comma before "type"
                write_json(body, &mut out);
                out[at] = b',';
            }
        }
        let line = String::from_utf8(out).expect("utf8");
        debug_assert_eq!(line, crate::util::to_json(self));
        line
    }
}

/// Read by hand: serde reads an enum tagged inside ("type") by buffering the whole entry, twice under `flatten`, and
/// a replay is all reads. An entry as the engine writes it (seq, at, type, then the type's fields) is read straight
/// into its variant with nothing between; one with its keys in another order is gathered first, then read.
impl<'de> Deserialize<'de> for Entry {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        let Line { seq, at, body } = d.deserialize_map(EntryVisitor { lines: false })?;
        let LineBody::Other(body) = body else { return Err(serde::de::Error::custom("an entry is read whole")) };
        Ok(Entry { seq, at, body })
    }
}

/// A text read from a journal line: the line's own bytes, unless it was written with escapes.
#[derive(Debug, Deserialize)]
pub struct Text<'a>(#[serde(borrow)] pub Cow<'a, str>);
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
#[derive(Deserialize)]
pub struct StartedLine<'a> {
    #[serde(borrow)]
    pub step: Text<'a>,
    pub input: Rc<Value>,
    pub attempt: u32,
}
#[derive(Deserialize)]
pub struct DoneLine<'a> {
    #[serde(borrow)]
    pub step: Text<'a>,
    pub outputs: Rc<Value>,
    #[serde(borrow)]
    pub port: Text<'a>,
    #[serde(borrow)]
    pub next: Vec<Text<'a>>,
}
impl<'a> Line<'a> {
    pub fn parse(line: &'a str) -> serde_json::Result<Line<'a>> {
        let mut de = serde_json::Deserializer::from_str(line);
        let entry = (&mut de).deserialize_map(EntryVisitor { lines: true })?;
        de.end()?;
        Ok(entry)
    }
}

enum EntryKey {
    Seq,
    At,
    Type,
    Other(String),
}
impl<'de> Deserialize<'de> for EntryKey {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct Key;
        impl Visitor<'_> for Key {
            type Value = EntryKey;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a key")
            }
            fn visit_str<E>(self, k: &str) -> std::result::Result<EntryKey, E> {
                Ok(match k {
                    "seq" => EntryKey::Seq,
                    "at" => EntryKey::At,
                    "type" => EntryKey::Type,
                    _ => EntryKey::Other(k.into()),
                })
            }
        }
        d.deserialize_str(Key)
    }
}

struct EntryVisitor {
    /// Read step_started and step_done as a replay wants them (`Line`).
    lines: bool,
}
impl<'de> Visitor<'de> for EntryVisitor {
    type Value = Line<'de>;
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a journal entry")
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> std::result::Result<Line<'de>, A::Error> {
        use serde::de::Error;
        let (mut seq, mut at, mut tag) = (None::<u64>, None::<f64>, None::<String>);
        let mut rest = serde_json::Map::new();
        while let Some(key) = map.next_key::<EntryKey>()? {
            match key {
                EntryKey::Seq => seq = Some(map.next_value()?),
                EntryKey::At => at = Some(map.next_value()?),
                EntryKey::Type => {
                    let name: Text = map.next_value()?;
                    if let (Some(seq), Some(at), true) = (seq, at, rest.is_empty()) {
                        use serde::de::value::MapAccessDeserializer as Fields;
                        let body = match name.as_ref() {
                            "step_started" if self.lines => LineBody::StepStarted(StartedLine::deserialize(Fields::new(&mut map))?),
                            "step_done" if self.lines => LineBody::StepDone(DoneLine::deserialize(Fields::new(&mut map))?),
                            tag => LineBody::Other(BodyRead::deserialize(Tagged { tag, map })?),
                        };
                        return Ok(Line { seq, at, body });
                    }
                    tag = Some(name.0.into_owned());
                }
                EntryKey::Other(k) => {
                    rest.insert(k, map.next_value()?);
                }
            }
        }
        let seq = seq.ok_or_else(|| A::Error::missing_field("seq"))?;
        let at = at.ok_or_else(|| A::Error::missing_field("at"))?;
        let tag = tag.ok_or_else(|| A::Error::missing_field("type"))?;
        // Its keys came in another order: written out again in the engine's order and read the usual way, so the
        // entry types have one reader (a second one, over a `Value`, was 27 KiB of the wasm module).
        use crate::util::{write_json, write_text};
        let mut line = Vec::with_capacity(128);
        line.extend_from_slice(b"{\"seq\":");
        write_json(&seq, &mut line);
        line.extend_from_slice(b",\"at\":");
        write_json(&at, &mut line);
        line.extend_from_slice(b",\"type\":");
        write_text(&tag, &mut line);
        for (key, value) in &rest {
            line.push(b',');
            write_text(key, &mut line);
            line.push(b':');
            write_json(value, &mut line);
        }
        line.push(b'}');
        let line = String::from_utf8(line).map_err(A::Error::custom)?;
        let mut de = serde_json::Deserializer::from_str(&line);
        let entry = (&mut de).deserialize_map(EntryVisitor { lines: false }).map_err(A::Error::custom)?;
        let LineBody::Other(body) = entry.body else { return Err(A::Error::custom("an entry is read whole")) };
        Ok(Line { seq, at, body: LineBody::Other(body) })
    }
}

/// An entry's map from after its "type": read as that variant of `BodyRead`, the keys left being its fields.
struct Tagged<'a, A> {
    tag: &'a str,
    map: A,
}
impl<'de, A: MapAccess<'de>> Deserializer<'de> for Tagged<'_, A> {
    type Error = A::Error;
    fn deserialize_any<V: Visitor<'de>>(self, _: V) -> std::result::Result<V::Value, A::Error> {
        Err(serde::de::Error::custom("an entry is read as its type"))
    }
    fn deserialize_enum<V: Visitor<'de>>(self, _: &'static str, _: &'static [&'static str], visitor: V) -> std::result::Result<V::Value, A::Error> {
        visitor.visit_enum(self)
    }
    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string bytes byte_buf option unit unit_struct
        newtype_struct seq tuple tuple_struct map struct identifier ignored_any
    }
}
impl<'de, A: MapAccess<'de>> EnumAccess<'de> for Tagged<'_, A> {
    type Error = A::Error;
    type Variant = Rest<A>;
    fn variant_seed<S: DeserializeSeed<'de>>(self, seed: S) -> std::result::Result<(S::Value, Rest<A>), A::Error> {
        let variant = seed.deserialize(serde::de::value::StrDeserializer::<A::Error>::new(self.tag))?;
        Ok((variant, Rest(self.map)))
    }
}
struct Rest<A>(A);
impl<'de, A: MapAccess<'de>> VariantAccess<'de> for Rest<A> {
    type Error = A::Error;
    fn unit_variant(self) -> std::result::Result<(), A::Error> {
        Err(serde::de::Error::custom("an entry has fields"))
    }
    fn newtype_variant_seed<T: DeserializeSeed<'de>>(self, _: T) -> std::result::Result<T::Value, A::Error> {
        Err(serde::de::Error::custom("an entry has fields"))
    }
    fn tuple_variant<V: Visitor<'de>>(self, _: usize, _: V) -> std::result::Result<V::Value, A::Error> {
        Err(serde::de::Error::custom("an entry has fields"))
    }
    fn struct_variant<V: Visitor<'de>>(self, _: &'static [&'static str], visitor: V) -> std::result::Result<V::Value, A::Error> {
        visitor.visit_map(self.0)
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
        graph: Rc<Value>,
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
    /// The run's W3C trace context ({traceparent, tracestate?}), written in run_started as given.
    #[serde(default, deserialize_with = "some", skip_serializing_if = "no")]
    pub trace: Option<Value>,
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
