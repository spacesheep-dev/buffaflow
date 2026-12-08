//! A run's state, and the ONE way it changes: apply(state, entry). The live engine writes an entry and applies it;
//! replay applies the same entries from the store. apply reads only the entry and the graph pinned in run_started.
use crate::contract::*;
use crate::plan::{compile, downstream, Flow, NodeTypes, Plan};
use crate::util::{is_blob_ref, join, rough_chars, Error, FastMap, FastSet, Obj, Result};
use crate::json::Value;
use std::borrow::Borrow;
use std::hash::Hash;
use std::rc::Rc;

/// A map that keeps the order things were put in, as a JS Map does, and can be walked by slot while it changes:
/// what is added during a walk is reached, what is removed is skipped.
#[derive(Clone, Debug)]
pub struct Ordered<K, V> {
    slots: Vec<Option<(K, V)>>,
    at: FastMap<K, usize>,
}
impl<K, V> Default for Ordered<K, V> {
    fn default() -> Self {
        Ordered { slots: Vec::new(), at: FastMap::default() }
    }
}
impl<K: Hash + Eq + Clone, V> Ordered<K, V> {
    pub fn len(&self) -> usize {
        self.at.len()
    }
    pub fn is_empty(&self) -> bool {
        self.at.is_empty()
    }
    pub fn has<Q: Hash + Eq + ?Sized>(&self, k: &Q) -> bool
    where
        K: Borrow<Q>,
    {
        self.at.contains_key(k)
    }
    pub fn get<Q: Hash + Eq + ?Sized>(&self, k: &Q) -> Option<&V>
    where
        K: Borrow<Q>,
    {
        self.at.get(k).and_then(|i| self.slots[*i].as_ref()).map(|s| &s.1)
    }
    pub fn get_mut<Q: Hash + Eq + ?Sized>(&mut self, k: &Q) -> Option<&mut V>
    where
        K: Borrow<Q>,
    {
        self.at.get(k).and_then(|i| self.slots[*i].as_mut()).map(|s| &mut s.1)
    }
    /// A new key goes last; a key already there keeps its place.
    pub fn set(&mut self, k: K, v: V) {
        match self.at.get(&k) {
            Some(i) => self.slots[*i] = Some((k, v)),
            None => {
                self.at.insert(k.clone(), self.slots.len());
                self.slots.push(Some((k, v)));
            }
        }
    }
    pub fn remove<Q: Hash + Eq + ?Sized>(&mut self, k: &Q) -> Option<V>
    where
        K: Borrow<Q>,
    {
        let i = self.at.remove(k)?;
        self.slots[i].take().map(|s| s.1)
    }
    pub fn slots(&self) -> usize {
        self.slots.len()
    }
    pub fn slot(&self, i: usize) -> Option<&(K, V)> {
        self.slots.get(i).and_then(Option::as_ref)
    }
    pub fn iter(&self) -> impl Iterator<Item = &(K, V)> {
        self.slots.iter().flatten()
    }
    pub fn keys(&self) -> impl Iterator<Item = &K> {
        self.iter().map(|s| &s.0)
    }
    /// Drop the empty slots. Never during a walk.
    pub fn compact(&mut self) {
        if self.slots.len() > 2 * self.at.len() + 32 {
            self.slots.retain(Option::is_some);
            self.at = self.slots.iter().flatten().enumerate().map(|(i, s)| (s.0.clone(), i)).collect();
        }
    }
}
pub type OrderedSet = Ordered<usize, ()>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Ready,
    Running,
    Waiting,
    Asking,
    Retry,
    Done,
    Failed,
    TimedOut,
}
impl Phase {
    pub fn open(self) -> bool {
        !matches!(self, Phase::Done | Phase::Failed | Phase::TimedOut)
    }
    pub fn name(self) -> &'static str {
        ["ready", "running", "waiting", "asking", "retry", "done", "failed", "timed_out"][self as usize]
    }
}

/// A value of more JSON characters than this (about) stays in the journal; a smaller one is kept in the state.
pub const KEEP_IN_STATE_CHARS: usize = 256;
pub fn stays_in_journal(v: &Value) -> bool {
    !is_blob_ref(v) && rough_chars(v, KEEP_IN_STATE_CHARS + 1) > KEEP_IN_STATE_CHARS
}

/// A step's input or outputs: in the state, in a blob, or left in the journal (the engine reads entry `seq` when the
/// value is needed), so a run's memory doesn't grow with its payloads.
#[derive(Clone, Debug)]
pub enum Stored {
    Inline(Rc<Value>),
    Blob(BlobRef),
    InJournal { seq: u64, outputs: bool },
}
impl Stored {
    fn of(v: &Rc<Value>, seq: u64, outputs: bool) -> Stored {
        if is_blob_ref(v) {
            Stored::Blob(BlobRef { blob: v["blob"].as_str().unwrap_or("").into(), bytes: v["bytes"].as_f64().unwrap_or(0.0) as u64 })
        } else if stays_in_journal(v) {
            Stored::InJournal { seq, outputs }
        } else {
            Stored::Inline(v.clone())
        }
    }
}

#[derive(Clone, Debug)]
pub struct Step {
    pub id: Rc<str>,
    /// Its node, as an index into the plan's nodes.
    pub plan: usize,
    pub flow: Option<Flow>,
    /// An iteration step ("send[3]").
    pub iter: bool,
    /// Started without being listed in a `next`: a value node pulled by a reader (or the event).
    pub pulled: bool,
    /// Set for a side step: the place where it left the main path.
    pub side: Option<String>,
    pub phase: Phase,
    pub open: bool,
    pub attempt: u32,
    /// Attempts before the current retry budget began.
    pub budget_base: u32,
    pub resets: u32,
    pub input: Option<Stored>,
    pub outputs: Option<Stored>,
    /// seq of the entry that last set it running: tells a current host answer from a stale one.
    pub run_seq: u64,
    pub started_at: f64,
    pub first_at: Option<f64>,
    pub ended_at: Option<f64>,
    pub first_seq: Option<u64>,
    pub last_seq: Option<u64>,
    pub wait: Option<Box<WaitSpec>>,
    pub deadline: Option<f64>,
    pub retry_at: Option<f64>,
    pub resume: Option<Box<Resume>>,
    pub error: Option<String>,
    pub skipped: bool,
    /// Join: the input ports that arrived.
    pub arrived: Option<Vec<String>>,
    /// For each: iterations started so far.
    pub iter_started: usize,
    /// For each: its items, kept in memory only (read back from its input when missing).
    pub items: Option<Rc<Vec<Value>>>,
    /// For each: how many items it has, once counted (-1: its items aren't a list). In memory only.
    pub item_count: Option<i64>,
}
impl Step {
    /// The iteration it is in: "" or "send[3]" or "send[3].files[0]".
    pub fn scope(&self) -> &str {
        scope_of(&self.id)
    }
    /// Where a closing step's execution targets live: an iteration's are in the iteration, the rest beside the step.
    pub fn target_scope(&self) -> &str {
        if self.iter {
            &self.id
        } else {
            self.scope()
        }
    }
    pub fn key(&self, run: &str) -> String {
        step_key(run, &self.id, self.resets)
    }
    /// Is it counted as open in `place` (an iteration scope, or "")?
    pub fn counts_in(&self, place: &str) -> bool {
        if self.pulled || self.side.as_ref().is_some_and(|s| place.len() <= s.len()) {
            return false;
        }
        let s = self.target_scope();
        place.is_empty() || s == place || (s.len() > place.len() && s.starts_with(place) && s.as_bytes()[place.len()] == b'.')
    }
}
pub fn step_key(run: &str, id: &str, resets: u32) -> String {
    if resets > 0 {
        format!("{run}/{id}#{resets}")
    } else {
        join(run, "/", id)
    }
}

#[derive(Clone, Debug)]
pub struct Ended {
    pub status: String,
    pub reason: Option<String>,
    pub at: f64,
    pub outputs: Option<Obj>,
}
#[derive(Clone, Debug, Default)]
pub struct JoinRec {
    pub ports: Vec<String>,
    pub side: Option<String>,
}

#[derive(Clone, Debug)]
pub struct RunState {
    pub run: String,
    pub scope: String,
    /// The start call's workflow ("" when none).
    pub workflow: String,
    pub graph: Rc<Value>,
    pub input: Value,
    pub start_key: Option<String>,
    pub actor: Option<Value>,
    /// The run's trace context, as run_started has it.
    pub trace: Option<Value>,
    pub node_types: Obj,
    pub plan: Rc<Plan>,
    pub seq: u64,
    pub started_at: f64,
    pub updated_at: f64,
    pub ended: Option<Ended>,
    /// Every step, in the order it was made; a reset leaves a hole.
    pub steps: Vec<Option<Step>>,
    pub by_id: FastMap<Rc<str>, usize>,
    /// In the order they first started.
    pub order: Vec<usize>,
    pub ready: OrderedSet,
    pub open_steps: OrderedSet,
    /// Waiting or asking, in the order they began to wait.
    pub waiting: OrderedSet,
    /// Steps a clock can change: waiting, asking, waiting to retry, running at the host.
    pub timed: OrderedSet,
    /// Non-side open steps per iteration ("send[3]") and per For each ("send"). A count that comes back to 0 stays
    /// (an iteration's opens and closes many times): ask `open_in`.
    open_main: FastMap<String, i64>,
    pub n_for_each_open: i64,
    pub signals: Ordered<String, Signal>,
    pub seen: FastSet<String>,
    pub fields: FastMap<String, Value>,
    pub joins: Ordered<String, JoinRec>,
    pub attempts: FastMap<String, u32>,
    pub reset_counts: FastMap<String, u32>,
    pub steps_done: u64,
    /// Every job the journal says it asked to cancel.
    pub job_cancels: Vec<(String, String)>,
}

pub fn permissive(name: &str) -> Option<NodeTypeInfo> {
    Some(NodeTypeInfo {
        name: name.into(),
        kind: NodeKind::Action,
        inputs: vec![],
        outputs: vec![PortSpec { name: "timeout".into(), execution: true, ..Default::default() }],
        timeout: None,
        version: None,
        ..Default::default()
    })
}

/// Rebuild a run's state from its journal alone. `node_types` only matters to an engine that will carry the run on.
pub fn replay<'a>(entries: impl IntoIterator<Item = &'a Entry>, node_types: NodeTypes) -> Result<Option<Box<RunState>>> {
    let mut st = None;
    for e in entries {
        apply(&mut st, e, node_types)?;
    }
    Ok(st)
}

pub fn scope_of(id: &str) -> &str {
    id.rfind('.').map_or("", |dot| &id[..dot])
}
fn last_part(id: &str) -> &str {
    &id[id.rfind('.').map_or(0, |dot| dot + 1)..]
}
/// "a[1].b[2].c", 1 -> "a[1]".
pub fn scope_at(scope: &str, depth: i32) -> &str {
    if depth <= 0 {
        return "";
    }
    scope.match_indices('.').nth(depth as usize - 1).map_or(scope, |(at, _)| &scope[..at])
}
pub fn depth_of(scope: &str) -> usize {
    if scope.is_empty() {
        0
    } else {
        1 + scope.matches('.').count()
    }
}
/// "send[3]" -> "send".
fn before_bracket(id: &str) -> &str {
    &id[..id.rfind('[').unwrap_or(0)]
}

impl RunState {
    pub fn find(&self, id: &str) -> Option<&Step> {
        self.by_id.get(id).and_then(|i| self.steps[*i].as_ref())
    }
    pub fn step(&self, i: usize) -> &Step {
        self.steps[i].as_ref().expect("a live step")
    }
    pub fn step_mut(&mut self, i: usize) -> &mut Step {
        self.steps[i].as_mut().expect("a live step")
    }
    fn need(&self, id: &str) -> Result<usize> {
        self.by_id.get(id).copied().ok_or_else(|| Error::Invalid(format!("journal of {}: step {id} has an entry before it started", self.run)))
    }
    fn node_of(&self, id: &str) -> Result<(usize, bool)> {
        let seg = last_part(id);
        let bracket = seg.find('[');
        let plan = self.plan.by_id.get(&seg[..bracket.unwrap_or(seg.len())]);
        plan.map(|p| (*p, bracket.is_some())).ok_or_else(|| Error::Invalid(format!("journal of {} names step {id}, which isn't in its graph", self.run)))
    }

    /// Has this iteration or For each a non-side step still open?
    pub fn open_in(&self, place: &str) -> bool {
        self.open_main.get(place).is_some_and(|n| *n != 0)
    }

    fn bump(&mut self, i: usize, by: i64) {
        let step = self.steps[i].as_ref().expect("a live step");
        if step.pulled {
            return;
        }
        // Its own iteration, that iteration's For each, the iteration around that, … up to (not including) the top.
        let mut a = if step.iter { before_bracket(&step.id) } else { step.scope() };
        let floor = step.side.as_ref().map_or(0, String::len);
        while a.len() > floor && !a.is_empty() {
            match self.open_main.get_mut(a) {
                Some(n) => *n += by,
                None => _ = self.open_main.insert(a.to_string(), by),
            }
            a = if a.ends_with(']') { before_bracket(a) } else { scope_of(a) };
        }
    }

    fn set_phase(&mut self, i: usize, phase: Phase) {
        let (was, was_open, counted) = {
            let s = self.step(i);
            (s.phase, s.open, s.flow == Some(Flow::ForEach) && !s.iter)
        };
        let host = self.step(i).flow.is_none();
        if phase.open() != was_open {
            self.step_mut(i).open = phase.open();
            if phase.open() {
                self.open_steps.set(i, ());
            } else {
                self.open_steps.remove(&i);
            }
            self.bump(i, if phase.open() { 1 } else { -1 });
        }
        if counted && (was == Phase::Running) != (phase == Phase::Running) {
            self.n_for_each_open += if was == Phase::Running { -1 } else { 1 };
        }
        let put = |set: &mut OrderedSet, yes: bool| {
            if !yes {
                set.remove(&i);
            } else if !set.has(&i) {
                set.set(i, ());
            }
        };
        if (was == Phase::Ready) != (phase == Phase::Ready) {
            put(&mut self.ready, phase == Phase::Ready);
        }
        self.step_mut(i).phase = phase;
        let waits = matches!(phase, Phase::Waiting | Phase::Asking);
        put(&mut self.waiting, waits);
        put(&mut self.timed, waits || phase == Phase::Retry || (phase == Phase::Running && host));
    }

    fn mk_step(&mut self, id: &str, phase: Phase, side: Option<String>, pulled: bool) -> Result<usize> {
        let (plan, iter) = self.node_of(id)?;
        let attempt = if self.attempts.is_empty() { 0 } else { self.attempts.get(id).copied().unwrap_or(0) };
        let id: Rc<str> = id.into();
        let step = Step {
            id: id.clone(),
            plan,
            flow: self.plan.nodes[plan].flow,
            iter,
            pulled,
            side,
            phase: Phase::Done,
            open: false,
            attempt,
            budget_base: attempt,
            resets: if self.reset_counts.is_empty() { 0 } else { self.reset_counts.get(&*id).copied().unwrap_or(0) },
            input: None,
            outputs: None,
            run_seq: 0,
            started_at: 0.0,
            first_at: None,
            ended_at: None,
            first_seq: None,
            last_seq: None,
            wait: None,
            deadline: None,
            retry_at: None,
            resume: None,
            error: None,
            skipped: false,
            arrived: None,
            iter_started: 0,
            items: None,
            item_count: None,
        };
        let i = self.steps.len();
        self.steps.push(Some(step));
        self.by_id.insert(id, i);
        self.set_phase(i, phase);
        Ok(i)
    }

    fn close(&mut self, i: usize, phase: Phase, port: &str, next: &[impl AsRef<str>], at: f64) -> Result<()> {
        self.set_phase(i, phase);
        let plan = self.plan.clone();
        let (prefix, side, node) = {
            let s = self.step_mut(i);
            s.ended_at = Some(at);
            (s.wait, s.deadline, s.retry_at, s.resume) = (None, None, None, None);
            (s.target_scope().to_string(), s.side.clone(), &plan.nodes[s.plan].id)
        };
        let Some(raw) = plan.raw.get(node) else { return Ok(()) };
        let from_port = |w: &&crate::plan::RawWire| port == "*" || w.port == port;
        let at_prefix = |id: &str| if prefix.is_empty() { id.to_string() } else { join(&prefix, ".", id) };
        // Arrivals at Joins: a wire from this port into a Join that hasn't run.
        for w in raw.iter().filter(from_port) {
            if w.side || w.to_node.and_then(|n| plan.nodes[n].flow) != Some(Flow::Join) {
                continue;
            }
            let jid = at_prefix(&w.to);
            if self.by_id.contains_key(jid.as_str()) {
                continue;
            }
            if !self.joins.has(&jid) {
                self.joins.set(jid.clone(), JoinRec { ports: vec![], side: side.clone() });
            }
            self.joins.get_mut(&jid).expect("just set").ports.push(w.to_port.clone());
        }
        for id in next {
            let id = id.as_ref();
            if self.by_id.contains_key(id) {
                continue;
            }
            let mut step_side = side.clone();
            if step_side.is_none() {
                let mut wires = raw.iter().filter(from_port).filter(|w| w.to == last_part(id)).peekable();
                if wires.peek().is_some() && wires.all(|w| w.side) {
                    step_side = Some(scope_of(id).to_string());
                }
            }
            self.mk_step(id, Phase::Ready, step_side, false)?;
        }
        Ok(())
    }

    /// Forget a node's step and every step of every node downstream of it, then make the node's step ready.
    fn reset(&mut self, id: &str, seq: u64) -> Result<()> {
        let plan = self.plan.clone();
        let gone = downstream(&plan, &plan.nodes[self.node_of(id)?.0].id);
        let old_side = self.find(id).and_then(|s| s.side.clone());
        for i in 0..self.steps.len() {
            let Some(step) = self.steps[i].take_if(|s| gone.contains(&plan.nodes[s.plan].id)) else { continue };
            self.attempts.insert(step.id.to_string(), step.attempt);
            self.reset_counts.insert(step.id.to_string(), step.resets + 1);
            self.by_id.remove(&*step.id);
        }
        for jid in self.joins.keys().cloned().collect::<Vec<_>>() {
            if gone.contains(&plan.nodes[self.node_of(&jid)?.0].id) {
                self.joins.remove(&jid);
            }
        }
        self.reset_counts.entry(id.to_string()).or_insert(1);
        // Rebuild what is counted from the steps that are left.
        let steps = std::mem::take(&mut self.steps);
        self.order.retain(|i| steps[*i].is_some());
        self.steps = steps;
        (self.ready, self.open_steps, self.waiting, self.timed) = Default::default();
        self.open_main.clear();
        (self.n_for_each_open, self.steps_done) = (0, 0);
        for i in 0..self.steps.len() {
            let Some(step) = self.steps[i].as_mut() else { continue };
            let phase = std::mem::replace(&mut step.phase, Phase::Done);
            step.open = false;
            let counts = step.flow == Some(Flow::ForEach) && !step.iter;
            let prefix = format!("{}[", step.id);
            if phase == Phase::Done {
                self.steps_done += 1;
            }
            self.set_phase(i, phase);
            if counts {
                let n = self.by_id.keys().filter(|other| other.starts_with(&prefix) && !other[prefix.len()..].contains('.')).count();
                self.step_mut(i).iter_started = n;
            }
        }
        let i = self.mk_step(id, Phase::Ready, old_side, false)?;
        self.step_mut(i).last_seq = Some(seq);
        Ok(())
    }

    pub fn status(&self) -> String {
        match &self.ended {
            Some(e) => e.status.clone(),
            None if !self.open_steps.is_empty() && self.open_steps.len() as i64 - self.waiting.len() as i64 - self.n_for_each_open <= 0 => "waiting".into(),
            None => "running".into(),
        }
    }

    /// The earliest time a clock should wake this run.
    pub fn next_wake(&self) -> Option<f64> {
        if self.ended.is_some() {
            return None;
        }
        let times = self.timed.keys().filter_map(|i| {
            let step = self.step(*i);
            match step.phase {
                Phase::Retry => step.retry_at,
                Phase::Running => Some(step.started_at + self.plan.nodes[step.plan].timeout_ms),
                _ => step.deadline,
            }
        });
        times.fold(None, |at: Option<f64>, t| Some(at.map_or(t, |a| a.min(t))))
    }

    /// A run's row in the runs index, from its state alone: what a store rebuilds from the journal.
    pub fn index_row(&self) -> RunIndexRow {
        let status = self.status();
        let mut row = RunIndexRow {
            run: self.run.clone(),
            scope: self.scope.clone(),
            workflow: self.workflow.clone(),
            graph_version: self.graph.get("version").and_then(Value::as_str).unwrap_or("").into(),
            status,
            started_at: self.started_at,
            updated_at: self.updated_at,
            ended_at: None,
            summary: None,
            deadline: None,
            waiting_on: None,
            steps: self.steps_done,
        };
        if let Some(e) = &self.ended {
            row.ended_at = Some(e.at);
            row.summary = e.reason.clone();
        } else if row.status == "waiting" {
            row.summary = self.waiting.keys().next().map(|i| format!("{}: waiting on {}", self.step(*i).id, self.step(*i).wait.as_ref().map_or("answer", |w| &w.on)));
            row.deadline = self.waiting.keys().filter_map(|i| self.step(*i).deadline).reduce(f64::min);
            let on = |i: &_| self.step(*i).wait.as_ref().map_or("answer", |w| w.on.as_str());
            row.waiting_on = self.waiting.keys().map(on).min_by_key(|on| crate::listing::wait_rank(Some(on))).map(String::from);
        }
        row
    }
}

pub fn apply(state: &mut Option<Box<RunState>>, e: &Entry, node_types: NodeTypes) -> Result<()> {
    if let Body::RunStarted { format, run, scope, workflow, graph, input, start_key, actor, trace, node_types: seen, .. } = &e.body {
        if *format > JOURNAL_FORMAT {
            return Err(Error::Invalid(format!("journal of {run} is format {format}; this engine reads up to {JOURNAL_FORMAT}")));
        }
        *state = Some(Box::new(RunState {
            run: run.clone(),
            scope: scope.clone(),
            workflow: workflow.clone().unwrap_or_default(),
            graph: graph.clone(),
            input: input.clone(),
            start_key: start_key.clone(),
            actor: actor.clone(),
            trace: trace.clone(),
            node_types: seen.clone(),
            plan: Rc::new(compile(graph, node_types)),
            seq: e.seq,
            started_at: e.at,
            updated_at: e.at,
            ended: None,
            steps: vec![],
            by_id: FastMap::default(),
            order: vec![],
            ready: Default::default(),
            open_steps: Default::default(),
            waiting: Default::default(),
            timed: Default::default(),
            open_main: FastMap::default(),
            n_for_each_open: 0,
            signals: Default::default(),
            seen: FastSet::default(),
            fields: FastMap::default(),
            joins: Default::default(),
            attempts: FastMap::default(),
            reset_counts: FastMap::default(),
            steps_done: 0,
            job_cancels: vec![],
        }));
        return Ok(());
    }
    state.as_mut().ok_or_else(|| Error::Invalid("a journal must begin with run_started".into()))?.apply(e)
}

/// `apply` for an entry read from its line (`Line::parse`).
pub fn apply_line(state: &mut Option<Box<RunState>>, line: Line, node_types: NodeTypes) -> Result<()> {
    let body = match line.body {
        LineBody::Other(body) => return apply(state, &Entry { seq: line.seq, at: line.at, body }, node_types),
        body => body,
    };
    let st = state.as_mut().ok_or_else(|| Error::Invalid("a journal must begin with run_started".into()))?;
    (st.seq, st.updated_at) = (line.seq, line.at);
    match body {
        LineBody::StepStarted(s) => st.step_started(line.seq, line.at, s.step.as_ref(), &s.input, s.attempt),
        LineBody::StepDone(s) => st.step_done(line.seq, line.at, s.step.as_ref(), &s.outputs, s.port.as_ref(), &s.next),
        LineBody::Other(_) => Ok(()),
    }
}

impl RunState {
    fn step_started(&mut self, seq: u64, at: f64, id: &str, input: &Rc<Value>, attempt: u32) -> Result<()> {
        let st = self;
        let i = match st.by_id.get(id).copied() {
            Some(i) => {
                st.set_phase(i, Phase::Running);
                i
            }
            None => {
                let seg = last_part(id);
                let (mut side, mut pulled) = (None, false);
                if seg.ends_with(']') {
                    side = st.find(before_bracket(id)).and_then(|fe| fe.side.clone());
                } else if st.plan.node(seg).and_then(|n| n.flow) == Some(Flow::Join) {
                    side = st.joins.get(id).and_then(|j| j.side.clone());
                } else {
                    pulled = true;
                }
                st.mk_step(id, Phase::Running, side, pulled)?
            }
        };
        if st.step(i).flow == Some(Flow::Join) {
            let arrived = st.joins.remove(id).map(|j| j.ports);
            let s = st.step_mut(i);
            s.arrived = arrived.or(s.arrived.take()).or(Some(vec![]));
        }
        if st.step(i).iter && attempt == 1 {
            if let Some(fe) = st.by_id.get(before_bracket(id)).copied() {
                st.step_mut(fe).iter_started += 1;
            }
        }
        let s = st.step_mut(i);
        s.attempt = attempt;
        s.input = Some(Stored::of(input, seq, false));
        (s.run_seq, s.started_at, s.retry_at, s.wait, s.deadline) = (seq, at, None, None, None);
        if s.first_seq.is_none() {
            (s.first_seq, s.first_at) = (Some(seq), Some(at));
            st.order.push(i);
        }
        st.step_mut(i).last_seq = Some(seq);
        Ok(())
    }

    fn step_done(&mut self, seq: u64, at: f64, step: &str, outputs: &Rc<Value>, port: &str, next: &[impl AsRef<str>]) -> Result<()> {
        let i = self.need(step)?;
        let s = self.step_mut(i);
        s.skipped |= s.phase == Phase::Asking;
        s.outputs = Some(Stored::of(outputs, seq, true));
        s.last_seq = Some(seq);
        self.steps_done += 1;
        self.close(i, Phase::Done, port, next, at)
    }

    /// Any entry but run_started.
    pub fn apply(&mut self, e: &Entry) -> Result<()> {
        let st = self;
        st.seq = e.seq;
        st.updated_at = e.at;
        // A host step that was waiting runs again: resumed by a signal or by its deadline.
        let resumed = |st: &mut RunState, i: usize, resume: Resume| {
            st.set_phase(i, Phase::Running);
            let s = st.step_mut(i);
            (s.resume, s.run_seq, s.started_at, s.wait, s.deadline) = (Some(Box::new(resume)), e.seq, e.at, None, None);
        };
        match &e.body {
            Body::RunStarted { .. } => {}
            Body::StepStarted { step, input, attempt, .. } => st.step_started(e.seq, e.at, step, input, *attempt)?,
            Body::StepDone { step, outputs, port, next } => st.step_done(e.seq, e.at, step, outputs, port, next)?,
            Body::StepWaiting { step, wait, deadline } => {
                let i = st.need(step)?;
                st.set_phase(i, if st.step(i).phase == Phase::Asking { Phase::Asking } else { Phase::Waiting });
                let s = st.step_mut(i);
                (s.wait, s.deadline, s.resume, s.last_seq) = (Some(Box::new(wait.clone())), *deadline, None, Some(e.seq));
            }
            Body::StepFailed { step, message, then, .. } => {
                let i = st.need(step)?;
                let s = st.step_mut(i);
                s.error = Some(message.clone());
                s.last_seq = Some(e.seq);
                if s.first_seq.is_none() {
                    (s.first_seq, s.first_at) = (Some(e.seq), Some(e.at));
                    st.order.push(i);
                }
                match then {
                    Then::Retry { retry_at } => {
                        st.set_phase(i, Phase::Retry);
                        st.step_mut(i).retry_at = Some(*retry_at);
                    }
                    Then::Ask { .. } => st.set_phase(i, Phase::Asking),
                    Then::Port { next, .. } => {
                        st.step_mut(i).outputs = Some(Stored::Inline(Rc::new(crate::json::json!({ "error": message }))));
                        st.close(i, Phase::Failed, "failed", next, e.at)?;
                    }
                    Then::RunFails { .. } => st.close(i, Phase::Failed, "", &[] as &[&str], e.at)?,
                }
            }
            Body::SignalReceived { signal } => {
                st.seen.insert(signal.id.clone());
                st.signals.set(signal.id.clone(), signal.clone());
            }
            Body::SignalTaken { signal_id, step } => {
                let signal = st.signals.remove(signal_id);
                if let Some(i) = st.by_id.get(step.as_str()).copied() {
                    st.step_mut(i).last_seq = Some(e.seq);
                    if let (Phase::Waiting, None, Some(signal)) = (st.step(i).phase, st.step(i).flow, signal) {
                        resumed(st, i, Resume::Signal { signal });
                    }
                }
            }
            Body::StepTimedOut { step, port, next } => {
                let i = st.need(step)?;
                st.step_mut(i).last_seq = Some(e.seq);
                match port {
                    Some(port) => st.close(i, Phase::TimedOut, port, next, e.at)?,
                    None if st.step(i).phase == Phase::Waiting && st.step(i).flow.is_none() => resumed(st, i, Resume::TimedOut { timed_out: true }),
                    None => {}
                }
            }
            Body::JobCancelRequested { step, job } => st.job_cancels.push((step.clone(), job.clone())),
            Body::StateSet { field, value } => {
                st.fields.insert(field.clone(), value.clone());
            }
            Body::StepReset { step, by, .. } => {
                st.ended = None;
                if by == "retry" {
                    let i = st.need(step)?;
                    let s = st.step_mut(i);
                    s.budget_base = s.attempt;
                    (s.error, s.outputs, s.input, s.wait, s.deadline, s.retry_at, s.resume, s.ended_at) = (None, None, None, None, None, None, None, None);
                    s.skipped = false;
                    s.last_seq = Some(e.seq);
                    st.set_phase(i, Phase::Ready);
                } else {
                    st.reset(step, e.seq)?;
                }
            }
            Body::RunEnded { status, reason, outputs, .. } => st.ended = Some(Ended { status: status.clone(), reason: reason.clone(), at: e.at, outputs: outputs.clone() }),
        }
        Ok(())
    }
}
