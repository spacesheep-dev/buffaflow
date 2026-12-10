//! The engine: it walks a graph, writes one journal per run, and never does a step's real work (the host does).
//! Rules: docs/semantics.md. A port of packages/core/src/engine.ts with no promises in it: every call runs its
//! transaction, then makes the host calls it decided on and journals their answers, until nothing more answers at once.
use crate::contract::*;
use crate::plan::{DataWire, Flow, WireKind, MAX_ITEMS, MAX_ITEMS_BYTES};
use crate::state::*;
use crate::util::*;
use crate::json::{json, Value};
use std::collections::VecDeque;
use std::hash::Hash;
use std::rc::Rc;

const INTERRUPTED: &str = "interrupted: the engine stopped before the host answered";
const INTERRUPTED_EXTRA: f64 = 3.0;
const ASK_TIMEOUT: &str = "7d";
const ASK_MS: f64 = 7.0 * 86_400_000.0;
const STEP_FAILED: &str = "step_failed";

/// Everything the engine is handed: all of its I/O.
pub struct Deps {
    pub store: Box<dyn Store>,
    pub timer: Box<dyn Timer>,
    pub clock: Box<dyn Clock>,
    pub host: Box<dyn Host>,
    pub ids: Box<dyn Ids>,
    pub limiter: Option<Box<dyn Limiter>>,
}

pub struct Options {
    /// Runs whose state is kept in memory between calls (the rest are replayed when next touched).
    pub max_cached_runs: usize,
    /// A run whose journal would pass this many entries fails with code "journal_full".
    pub max_journal_entries: u64,
    /// The most a For each's items may take as JSON, in bytes.
    pub max_items_bytes: usize,
    /// Called after every append, for live views.
    pub on_append: Option<Box<dyn FnMut(&str, &[Entry])>>,
}
impl Default for Options {
    fn default() -> Self {
        Options { max_cached_runs: 256, max_journal_entries: MAX_JOURNAL_ENTRIES, max_items_bytes: MAX_ITEMS_BYTES, on_append: None }
    }
}

/// The last `cap` values put in, by key.
struct Lately<K, V> {
    map: FastMap<K, V>,
    order: VecDeque<K>,
    cap: usize,
}
impl<K: Hash + Eq + Clone, V: Clone> Lately<K, V> {
    fn new(cap: usize) -> Self {
        Lately { map: FastMap::default(), order: VecDeque::new(), cap }
    }
    fn put(&mut self, k: K, v: V) {
        if self.map.insert(k.clone(), v).is_none() {
            self.order.push_back(k);
            if self.order.len() > self.cap {
                self.order.pop_front().map(|old| self.map.remove(&old));
            }
        }
    }
    fn remove(&mut self, k: &K) {
        if self.map.remove(k).is_some() {
            self.order.retain(|old| old != k);
        }
    }
}

#[derive(Clone)]
struct Call {
    id: u64,
    step: String,
    run_seq: u64,
    req: StepRequest,
    /// The limiter slot it holds: the node type.
    slot: Option<String>,
}
struct Cancel {
    step: String,
    job: String,
    key: String,
}

#[derive(Default)]
struct Runtime {
    st: Option<Box<RunState>>,
    /// Host calls out from this engine, by step: the run_seq they were made for and the call's id.
    inflight: FastMap<String, (u64, u64)>,
    /// Limiter slots held by calls the host hasn't answered: step, run_seq, node type.
    held: Vec<(String, u64, String)>,
    /// What the run's timer is set to; None: not known (set it again).
    timer_at: Option<Option<f64>>,
    limiter_at: Option<f64>,
    /// Just replayed from the store: the index row and the job cancels may not have landed before a crash.
    cold: bool,
    index_stale: bool,
    /// What the caller said of the slots a parked transaction asked for, by node type: how many of them are still to
    /// be used, and the time to try again if the limiter refused the one after them.
    grants: Vec<(String, u32, Option<f64>)>,
    /// The time of a transaction that is being worked out again with its `grants`.
    now: Option<f64>,
    /// What a limiter that answers after the call last refused, by node type: how many slots it is guessed to give.
    guesses: Vec<Guess>,
}

/// A limiter that answers after the call refused a slot of this type: until it shows otherwise, a transaction is
/// worked out with only as many slots as it is guessed to give, so that its answer most often says "as guessed" and
/// the transaction is written as it stands. A wrong guess costs what no guess costs: working it out again.
struct Guess {
    ty: String,
    /// Slots of this type the run has given back since the refusal.
    credit: u32,
    /// The limit is on how many run at once: it gives what was given back. Else it is on time: nothing until `until`.
    by_release: bool,
    /// The refusal's time to try again.
    until: f64,
}
impl Runtime {
    /// Slots that went back to the limiter: room it is guessed to have again.
    fn gave_back(&mut self, slots: &[String]) {
        for ty in slots {
            if let Some(g) = self.guesses.iter_mut().find(|g| g.ty == *ty) {
                g.credit += 1;
            }
        }
    }
}

struct Ctx {
    run: String,
    rt: Runtime,
    st: Box<RunState>,
    now: f64,
    out: Vec<Entry>,
    calls: Vec<Call>,
    closers: Vec<usize>,
    shared: Vec<(String, Value)>,
    cancels: Vec<Cancel>,
    acquired: Vec<String>,
    /// Slots taken as given from a limiter that answers after the call (`Limiter::asks`), in the order taken.
    asked: Vec<String>,
    /// Types it took a refusal of as given (the limiter is guessed to have no more): the limiter is asked for one
    /// slot more than `asked` has, to hear the refusal and its time.
    probed: Vec<String>,
    /// It wrote a refusal's time in an entry while that time was only guessed: it can't be written as it stands.
    inexact: bool,
    refused: FastSet<String>,
    finished: FastSet<String>,
    progress: bool,
    due_now: bool,
}

enum Read {
    None,
    Has(Value),
    Blocked,
    Failed(String),
}
#[derive(Default)]
struct Resolved {
    input: Value,
    blocked: bool,
    error: Option<String>,
}

struct Parked {
    ctx: Ctx,
    /// The call whose answer it journals (`Engine::answer`): no longer in flight once it is written.
    flown: Vec<(String, u64)>,
    /// The answers that came at once which it journals: worked out again from these if a slot is refused.
    batch: Option<Vec<(Call, Value)>>,
}

pub struct Engine {
    d: Deps,
    o: Options,
    runtimes: Ordered<String, Runtime>,
    blobs: Lately<String, Rc<Value>>,
    /// Values the state left in the journal that were written or read lately, by run and seq.
    lately: Lately<(String, u64), Rc<Value>>,
    launches: VecDeque<(String, Vec<Call>, Vec<Cancel>)>,
    calls_made: u64,
    /// Transactions worked out and not written, by run: each waits for `grant`.
    parked: FastMap<String, Parked>,
}

fn needs_blob(v: &Value) -> bool {
    json_over(v, STORE_INLINE_LIMIT) || is_blob_ref(v)
}
fn blob_ref(v: &Value) -> BlobRef {
    BlobRef { blob: v["blob"].as_str().unwrap_or("").into(), bytes: v["bytes"].as_f64().unwrap_or(0.0) as u64 }
}
fn size_text(bytes: usize) -> String {
    let (n, unit) = if bytes >= 1024 * 1024 { (bytes as f64 / 1_048_576.0, "MB") } else { (bytes as f64 / 1024.0, "KB") };
    format!("{} {unit}", js_num(js_round(n * 10.0) / 10.0))
}
fn ended(ctx: &Ctx) -> bool {
    ctx.st.ended.is_some()
}

impl Engine {
    pub fn new(deps: Deps, options: Options) -> Engine {
        Engine { d: deps, o: options, runtimes: Default::default(), blobs: Lately::new(64), lately: Lately::new(256), launches: VecDeque::new(), calls_made: 0, parked: Default::default() }
    }

    // ---------- blobs ----------

    fn put_json(&mut self, v: &Value) -> Result<Value> {
        let r = self.d.store.put_blob(to_json(v).as_bytes())?;
        self.blobs.put(r.blob.clone(), Rc::new(v.clone()));
        Ok(json!({ "blob": r.blob, "bytes": r.bytes }))
    }
    fn stored(&mut self, v: &Value) -> Result<Value> {
        if needs_blob(v) {
            self.put_json(v)
        } else {
            Ok(v.clone())
        }
    }
    /// What the journal holds for a step's input or outputs: the value itself, or the blob it was put in.
    fn stored_rc(&mut self, v: &Rc<Value>) -> Result<Rc<Value>> {
        if needs_blob(v) {
            self.put_json(v).map(Rc::new)
        } else {
            Ok(v.clone())
        }
    }
    fn get_json(&mut self, r: &BlobRef) -> Result<Rc<Value>> {
        if let Some(v) = self.blobs.map.get(&r.blob) {
            return Ok(v.clone());
        }
        let v: Rc<Value> = Rc::new(crate::json::from_slice(&self.d.store.get_blob(r)?).map_err(|e| Error::Store(format!("blob {}: {e}", r.blob)))?);
        self.blobs.put(r.blob.clone(), v.clone());
        Ok(v)
    }
    /// A step's input or outputs, wherever the state left it.
    fn record(&mut self, run: &str, v: Option<&Stored>) -> Result<Rc<Value>> {
        match v {
            None => Ok(Rc::new(json!({}))),
            Some(Stored::Inline(v)) => Ok(v.clone()),
            Some(Stored::Blob(r)) => self.get_json(r),
            Some(Stored::InJournal { seq, outputs }) => {
                let key = (run.to_string(), *seq);
                if let Some(had) = self.lately.map.get(&key) {
                    return Ok(had.clone());
                }
                let got = match self.d.store.read(run, seq - 1, Some(1))?.pop() {
                    Some(Entry { seq: s, body: Body::StepStarted { input, .. }, .. }) if s == *seq && !outputs => input,
                    Some(Entry { seq: s, body: Body::StepDone { outputs: out, .. }, .. }) if s == *seq && *outputs => out,
                    _ => return Err(Error::Invalid(format!("run {run}: entry {seq} has no {}", if *outputs { "outputs" } else { "input" }))),
                };
                let value = if is_blob_ref(&got) { self.get_json(&blob_ref(&got))? } else { got };
                self.lately.put(key, value.clone());
                Ok(value)
            }
        }
    }

    // ---------- loading ----------

    /// Apply the journal after `after` to `st`, a page at a time: a long journal is never held whole.
    fn apply_from(&self, run: &str, st: &mut Option<Box<RunState>>, after: u64, last: u64) -> Result<()> {
        let host = &self.d.host;
        let mut seq = after;
        while seq < last {
            let from = seq;
            // Straight from the store's lines into the state when it keeps lines; else entry by entry.
            let by_line = self.d.store.read_lines(run, seq, 2000, &mut |line| {
                let line = Line::parse(line).map_err(|e| Error::Store(format!("journal of {run}: {e}")))?;
                seq = line.seq;
                apply_line(st, line, &|name| host.node_type(name))
            })?;
            if !by_line {
                for e in &self.d.store.read(run, seq, Some(2000))? {
                    seq = e.seq;
                    apply(st, e, &|name| host.node_type(name))?;
                }
            }
            if seq == from {
                break;
            }
        }
        Ok(())
    }

    /// The run's state, up to the journal's last entry. `fresh`: check the store even when we have it in memory.
    fn load(&self, run: &str, rt: &mut Runtime, fresh: bool) -> Result<()> {
        if rt.st.is_some() && !fresh {
            return Ok(());
        }
        let last = self.d.store.last_seq(run)?;
        if rt.st.as_ref().is_some_and(|st| st.seq == last) {
            return Ok(());
        }
        if let Some(st) = rt.st.take() {
            let had = st.seq;
            let mut st = Some(st);
            if had == last || (had < last && self.apply_from(run, &mut st, had, last).is_ok()) {
                rt.st = st;
                if had < last {
                    rt.timer_at = None;
                }
                return Ok(());
            }
        }
        if last == 0 {
            return Ok(());
        }
        self.apply_from(run, &mut rt.st, 0, last)?;
        rt.timer_at = None;
        rt.cold = true;
        let row = self.d.store.get_index(run)?;
        rt.index_stale = rt.st.as_ref().is_some_and(|st| row.is_none_or(|r| r.status != st.status() || r.steps != st.steps_done || r.updated_at != st.updated_at || r.workflow != st.workflow));
        Ok(())
    }

    // ---------- transactions ----------

    fn take_runtime(&mut self, run: &str) -> Runtime {
        self.runtimes.remove(run).unwrap_or_default()
    }
    fn keep_runtime(&mut self, run: &str, rt: Runtime) {
        self.runtimes.set(run.to_string(), rt);
        if self.runtimes.len() > self.o.max_cached_runs {
            let idle: Vec<String> = self.runtimes.iter().filter(|(id, old)| id != run && old.inflight.is_empty() && old.held.is_empty()).map(|s| s.0.clone()).collect();
            for id in idle.iter().take(self.runtimes.len() - self.o.max_cached_runs) {
                self.runtimes.remove(id);
            }
            self.runtimes.compact();
        }
    }

    fn emit(&mut self, ctx: &mut Ctx, body: Body) -> Result<()> {
        let e = Entry { seq: ctx.st.seq + 1, at: ctx.now, body };
        ctx.st.apply(&e)?;
        // What the state leaves in the journal is likely read next (the following step's input): keep it at hand.
        if let Body::StepDone { outputs: v, .. } | Body::StepStarted { input: v, .. } = &e.body {
            if stays_in_journal(v) {
                self.lately.put((ctx.run.clone(), e.seq), v.clone());
            }
        }
        ctx.out.push(e);
        Ok(())
    }

    /// Slots the caller got for a transaction and it didn't use go back; its time is no longer kept.
    fn drop_grants(&self, ctx: &mut Ctx) {
        let spare: Vec<String> = std::mem::take(&mut ctx.rt.grants).into_iter().flat_map(|(ty, left, _)| std::iter::repeat_n(ty, left as usize)).collect();
        self.release(&ctx.st.scope, &spare);
        ctx.rt.gave_back(&spare);
        ctx.rt.now = None;
    }
    /// Write what the transaction decided. Err: the append failed (nothing written). Ok(Some): a later write failed.
    fn write(&mut self, ctx: &mut Ctx) -> Result<Option<Error>> {
        self.drop_grants(ctx);
        if let Some(first) = ctx.out.first() {
            self.d.store.append(&ctx.run, &ctx.out, first.seq - 1)?;
        }
        let rt = &mut ctx.rt;
        let st = &ctx.st;
        let now = ctx.now;
        let mut after = || -> Result<()> {
            if !ctx.out.is_empty() || rt.index_stale {
                self.d.store.put_index(&st.index_row())?;
                rt.index_stale = false;
                for (field, value) in &ctx.shared {
                    self.d.store.set_shared_state(&st.scope, &st.workflow, field, value)?;
                }
            }
            let mut at = st.next_wake();
            if let Some(limit) = rt.limiter_at.filter(|_| st.ended.is_none()) {
                // What is due and still waiting (a retry) was refused by the limiter: it wakes at the limiter's time,
                // not at its own, which has passed.
                at = Some(at.filter(|a| *a > now).map_or(limit, |a| a.min(limit)));
            }
            if rt.timer_at != Some(at) {
                match at {
                    Some(at) => self.d.timer.wake_at(&ctx.run, at)?,
                    None => self.d.timer.clear(&ctx.run)?,
                }
                rt.timer_at = Some(at);
            }
            Ok(())
        };
        let failure = after().err();
        if failure.is_some() {
            rt.timer_at = None;
        }
        if let (false, Some(on_append)) = (ctx.out.is_empty(), self.o.on_append.as_mut()) {
            on_append(&ctx.run, &ctx.out);
        }
        Ok(failure)
    }

    fn release(&self, scope: &str, slots: &[String]) {
        if let Some(limiter) = &self.d.limiter {
            slots.iter().for_each(|ty| limiter.release(scope, ty));
        }
    }
    /// Take back what a transaction that won't be written had set up.
    fn unmake(&self, ctx: &mut Ctx) {
        for c in ctx.calls.drain(..) {
            if ctx.rt.inflight.get(&c.step).is_some_and(|f| f.1 == c.id) {
                ctx.rt.inflight.remove(&c.step);
            }
        }
        self.release(&ctx.st.scope, &ctx.acquired);
        ctx.rt.gave_back(&ctx.acquired);
        ctx.acquired.clear();
        ctx.asked.clear();
        ctx.probed.clear();
    }

    /// The journal's cap: a run whose journal has reached it fails here, at the end of the transaction that reached it.
    fn cap_journal(&mut self, ctx: &mut Ctx) -> Result<()> {
        let max = self.o.max_journal_entries;
        if ended(ctx) || ctx.st.seq < max || ctx.out.is_empty() {
            return Ok(());
        }
        self.unmake(ctx);
        let reason = format!("journal_full: the run's journal has {} entries; the most is {max}. Split the work over more runs.", ctx.st.seq);
        self.end_run(ctx, "failed", Some(reason), Some("journal_full"))
    }

    fn new_ctx(&self, run: &str, rt: Runtime, mut st: Box<RunState>) -> Ctx {
        (st.ready.compact(), st.open_steps.compact(), st.waiting.compact(), st.timed.compact(), st.joins.compact(), st.signals.compact());
        Ctx {
            run: run.to_string(),
            st,
            now: rt.now.unwrap_or_else(|| self.d.clock.now()),
            rt,
            out: vec![],
            calls: vec![],
            closers: vec![],
            shared: vec![],
            cancels: vec![],
            acquired: vec![],
            asked: vec![],
            probed: vec![],
            inexact: false,
            refused: FastSet::default(),
            finished: FastSet::default(),
            progress: false,
            due_now: false,
        }
    }

    /// The end of a transaction: the walk, one append, and the host calls it decided on queued for after.
    fn finish(&mut self, ctx: &mut Ctx, walk: bool) -> Result<Option<Error>> {
        if walk {
            if std::mem::take(&mut ctx.rt.cold) && ended(ctx) {
                // Just replayed: an ended run's job cancels are asked again (the first ask may have died with the process).
                let again =
                    ctx.st.job_cancels.iter().map(|(step, job)| Cancel { step: step.clone(), job: job.clone(), key: ctx.st.find(step).map_or(format!("{}/{step}", ctx.run), |s| s.key(&ctx.run)) });
                ctx.cancels.extend(again.collect::<Vec<_>>());
            }
            self.advance(ctx)?;
            self.cap_journal(ctx)?;
        }
        // Slots a limiter answers after the call were taken as given: nothing is written until `grant` confirms them.
        if !ctx.asked.is_empty() || !ctx.probed.is_empty() {
            return Err(Error::Parked);
        }
        self.write(ctx)
    }

    /// One transaction: the state, `f` (which emits entries), the walk, one append.
    fn transact<R>(&mut self, run: &str, fresh: bool, f: &mut dyn FnMut(&mut Engine, Option<&mut Ctx>) -> Result<R>) -> Result<R> {
        if self.parked.contains_key(run) {
            return Err(Error::Parked);
        }
        let mut rt = self.take_runtime(run);
        for attempt in 0.. {
            if let Err(e) = self.load(run, &mut rt, fresh || attempt > 0) {
                self.keep_runtime(run, rt);
                return Err(e);
            }
            let Some(st) = rt.st.take() else { break };
            let mut ctx = self.new_ctx(run, rt, st);
            let done = f(self, Some(&mut ctx)).and_then(|r| Ok((r, self.finish(&mut ctx, true)?)));
            if matches!(done, Err(Error::Parked)) {
                self.parked.insert(run.to_string(), Parked { ctx, flown: vec![], batch: None });
                return Err(Error::Parked);
            }
            if matches!(&done, Err(e) if !matches!(e, Error::JournalConflict { .. }) || attempt >= 5) {
                self.drop_grants(&mut ctx);
            }
            rt = self.settle_ctx(ctx, done.is_ok());
            match done {
                Ok((r, failure)) => {
                    self.keep_runtime(run, rt);
                    return failure.map_or(Ok(r), Err);
                }
                Err(e) if !matches!(e, Error::JournalConflict { .. }) || attempt >= 5 => {
                    self.keep_runtime(run, rt);
                    return Err(e);
                }
                Err(_) => {}
            }
        }
        self.keep_runtime(run, rt);
        f(self, None)
    }

    /// Give a transaction's runtime back: with its host calls queued if it was written, else as it was before.
    fn settle_ctx(&mut self, mut ctx: Ctx, written: bool) -> Runtime {
        if written {
            self.launches.push_back((ctx.run, ctx.calls, ctx.cancels));
            ctx.rt.st = Some(ctx.st);
        } else {
            self.unmake(&mut ctx);
            // Its entries were kept at hand by seq as they were made: another writer's entries have those seqs now.
            for e in &ctx.out {
                self.lately.remove(&(ctx.run.clone(), e.seq));
            }
            ctx.rt.st = ctx.out.is_empty().then_some(ctx.st);
        }
        ctx.rt
    }

    /// Make the host calls the transactions decided on; journal the answers that come at once, all of one
    /// transaction's in one append, in the order their steps started.
    fn drain(&mut self) -> Result<()> {
        let mut first_error = Ok(());
        // A run whose transaction waits for its limiter slots makes no calls until `grant`, which drains again.
        while self.launches.front().is_some_and(|l| !self.parked.contains_key(&l.0)) {
            let Some((run, calls, cancels)) = self.launches.pop_front() else { break };
            let mut batch = Vec::new();
            let mut waiting = Vec::new();
            for call in calls {
                match self.d.host.run_step(&call.req, call.run_seq) {
                    Some(mut res) => {
                        js_normalise(&mut res);
                        batch.push((call, res));
                    }
                    None => waiting.extend(call.slot.map(|ty| (call.step, call.run_seq, ty))),
                }
            }
            for c in cancels {
                self.d.host.cancel_job(&run, &c.step, &c.job, &c.key);
            }
            if let (false, Some(rt)) = (waiting.is_empty(), self.runtimes.get_mut(&run)) {
                rt.held.extend(waiting);
            }
            if batch.is_empty() {
                continue;
            }
            for (call, _) in &batch {
                self.release(&call.req.scope, call.slot.as_slice());
                if let Some(rt) = self.runtimes.get_mut(&run) {
                    rt.gave_back(call.slot.as_slice());
                }
            }
            let res = self.answers(&run, &batch);
            if first_error.is_ok() {
                first_error = res;
            }
        }
        first_error
    }

    fn answers(&mut self, run: &str, batch: &[(Call, Value)]) -> Result<()> {
        let res = self.transact(run, false, &mut |eng, ctx| {
            let Some(ctx) = ctx else { return Ok(()) };
            batch.iter().try_for_each(|(call, res)| eng.handle_result(ctx, &call.step, call.run_seq, res))
        });
        if let (Err(Error::Parked), Some(parked)) = (&res, self.parked.get_mut(run)) {
            parked.batch = Some(batch.to_vec());
            return res;
        }
        // Only now are these calls no longer in flight: a wake that ran meanwhile must not call the host again.
        if let Some(rt) = self.runtimes.get_mut(run) {
            for (call, _) in batch {
                if rt.inflight.get(&call.step).is_some_and(|f| f.1 == call.id) {
                    rt.inflight.remove(&call.step);
                }
            }
        }
        res
    }

    /// One of the API's change calls: its transaction, then the host calls.
    fn call<R>(&mut self, run: &str, f: &mut dyn FnMut(&mut Engine, Option<&mut Ctx>) -> Result<R>) -> Result<R> {
        let r = self.transact(run, true, f);
        let drained = self.drain();
        r.and_then(|r| drained.map(|_| r))
    }

    // ---------- the walk ----------

    fn advance(&mut self, ctx: &mut Ctx) -> Result<()> {
        if ended(ctx) {
            return Ok(());
        }
        if let Some(error) = &ctx.st.plan.error {
            let reason = format!("the graph can't run any more: {error}");
            return self.end_run(ctx, "failed", Some(reason), Some("graph_invalid"));
        }
        ctx.rt.limiter_at = None;
        let mut check_clock = ctx.rt.timer_at.is_none_or(|at| at.is_some_and(|at| ctx.now >= at));
        loop {
            ctx.progress = false;
            if check_clock || ctx.due_now {
                (check_clock, ctx.due_now) = (false, false);
                self.pass_deadlines(ctx)?;
            }
            let mut i = 0;
            while !ended(ctx) && i < ctx.st.ready.slots() {
                if let Some(&(step, _)) = ctx.st.ready.slot(i) {
                    self.start_ready(ctx, step)?;
                }
                i += 1;
            }
            if !ended(ctx) && !ctx.closers.is_empty() {
                self.settle(ctx)?;
            }
            if ended(ctx) {
                return Ok(());
            }
            if !ctx.progress && !ctx.due_now {
                break;
            }
        }
        // Running in the journal but not in flight here (a restart, or another process's step): call the host again.
        for i in 0..ctx.st.timed.slots() {
            let Some(&(step, _)) = ctx.st.timed.slot(i) else { continue };
            let s = ctx.st.step(step);
            if s.phase == Phase::Running && ctx.rt.inflight.get(&*s.id).map(|f| f.0) != Some(s.run_seq) {
                let input = self.record(&ctx.run, s.input.clone().as_ref())?;
                self.push_call(ctx, step, &input, None);
            }
        }
        if ctx.st.open_steps.is_empty() {
            self.end_run(ctx, "done", None, None)?;
        }
        Ok(())
    }

    fn pass_deadlines(&mut self, ctx: &mut Ctx) -> Result<()> {
        let now = ctx.now;
        let plan = ctx.st.plan.clone();
        let mut i = 0;
        while !ended(ctx) && i < ctx.st.timed.slots() {
            let Some(&(step, _)) = ctx.st.timed.slot(i) else {
                i += 1;
                continue;
            };
            i += 1;
            let s = ctx.st.step(step).clone();
            let p = &plan.nodes[s.plan];
            let timed_out = |port: Option<&str>, next: Vec<String>| Body::StepTimedOut { step: s.id.to_string(), port: port.map(String::from), next };
            if s.phase == Phase::Retry {
                if s.retry_at.is_some_and(|at| at <= now) {
                    self.start_attempt(ctx, step)?;
                }
            } else if s.phase == Phase::Running {
                if s.started_at + p.timeout_ms > now {
                    continue;
                }
                let message = format!("timed out after {}", p.timeout_text);
                if ctx.rt.inflight.get(&*s.id).is_some_and(|f| f.0 == s.run_seq) {
                    ctx.rt.inflight.remove(&*s.id);
                    self.fail_attempt(ctx, step, &message, true, false, "timed_out")?;
                } else if ((s.attempt - s.budget_base) as f64) < p.retry.as_ref().map_or(1.0, |r| r.max) + INTERRUPTED_EXTRA {
                    // Nobody here is waiting for this call: it was lost with its process (a crash, a deploy). That is
                    // not the step's failure. It runs again (same key), a few times more than its retries allow.
                    (ctx.progress, ctx.due_now) = (true, true);
                    self.emit(ctx, Body::StepFailed { step: s.id.to_string(), attempt: s.attempt, message: INTERRUPTED.into(), then: Then::Retry { retry_at: now } })?;
                } else {
                    self.fail_attempt(ctx, step, &message, false, false, "timed_out")?;
                }
            } else if s.deadline.is_some_and(|d| d <= now) {
                ctx.progress = true;
                let on = s.wait.as_ref().map(|w| w.on.as_str());
                if s.phase == Phase::Asking {
                    self.emit(ctx, timed_out(None, vec![]))?;
                    self.fail_final(ctx, step, s.error.as_deref().unwrap_or("no answer"), None, STEP_FAILED)?;
                } else if on == Some("time") {
                    self.close_done(ctx, step, json!({}), "then", None)?;
                } else if s.flow == Some(Flow::Wait) {
                    if p.targets("timeout").is_empty() {
                        self.emit(ctx, timed_out(None, vec![]))?;
                        self.fail_final(ctx, step, &format!("timed out waiting on {}", on.unwrap_or("event")), None, "timed_out")?;
                    } else {
                        self.emit(ctx, timed_out(Some("timeout"), next_of(&ctx.st, step, "timeout")))?;
                        ctx.closers.push(step);
                    }
                } else {
                    // A host step: it runs again with resume {timedOut}, and its answer closes it.
                    self.emit(ctx, timed_out(None, vec![]))?;
                    let input = self.record(&ctx.run, s.input.as_ref())?;
                    self.push_call(ctx, step, &input, None);
                }
            }
        }
        Ok(())
    }

    fn start_ready(&mut self, ctx: &mut Ctx, step: usize) -> Result<()> {
        let plan = ctx.st.plan.clone();
        let s = ctx.st.step(step).clone();
        let p = &plan.nodes[s.plan];
        if p.flow.is_some() && s.iter {
            return Ok(()); // an iteration is started by its For each, never from the ready list
        }
        let collect_result = p.flow == Some(Flow::Collect) && depth_of(s.scope()) < p.chain.len();
        let mut input = Rc::new(json!({}));
        if !(collect_result || matches!(p.flow, Some(Flow::Join | Flow::Parallel))) {
            let r = self.resolve_input(ctx, s.plan, s.scope())?;
            if r.blocked {
                return Ok(());
            }
            if let Some(error) = r.error {
                return self.fail_final(ctx, step, &error, Some(0), STEP_FAILED);
            }
            input = Rc::new(r.input);
        }
        let mut slot = None;
        if p.flow.is_none() {
            match self.acquire(ctx, &p.type_name) {
                Some(got) => slot = got,
                None => return Ok(()),
            }
        }
        ctx.progress = true;
        let stored = self.stored_rc(&input)?;
        self.emit(ctx, Body::StepStarted { step: s.id.to_string(), node: p.id.clone(), input: stored, key: s.key(&ctx.run), attempt: s.attempt + 1 })?;
        if p.flow.is_none() {
            self.push_call(ctx, step, &input, slot);
            return Ok(());
        }
        self.run_flow(ctx, step, &input, collect_result)
    }

    /// A new attempt of a step that has run before: same key, same input.
    fn start_attempt(&mut self, ctx: &mut Ctx, step: usize) -> Result<bool> {
        let s = ctx.st.step(step).clone();
        let p = &ctx.st.plan.clone().nodes[s.plan];
        let input = self.record(&ctx.run, s.input.as_ref())?;
        let Some(slot) = self.acquire(ctx, &p.type_name) else { return Ok(false) };
        ctx.progress = true;
        // The same input again: a blob stays a blob, a value the state left in the journal is written out again.
        let stored = match &s.input {
            Some(Stored::Blob(r)) => Rc::new(json!({ "blob": r.blob, "bytes": r.bytes })),
            _ => input.clone(),
        };
        self.emit(ctx, Body::StepStarted { step: s.id.to_string(), node: p.id.clone(), input: stored, key: s.key(&ctx.run), attempt: s.attempt + 1 })?;
        self.push_call(ctx, step, &input, slot);
        Ok(true)
    }

    /// A limiter slot for one attempt. None: refused. Some(None): there is no limiter.
    fn acquire(&mut self, ctx: &mut Ctx, node_type: &str) -> Option<Option<String>> {
        let Some(limiter) = &self.d.limiter else { return Some(None) };
        if ctx.refused.contains(node_type) {
            return None;
        }
        let got = if limiter.asks(&ctx.st.scope, node_type) {
            // Answered after the call: what the caller said of an earlier try at this transaction, slot by slot in
            // the order asked; past that, taken as given, and the transaction waits to be confirmed.
            match ctx.rt.grants.iter_mut().find(|g| g.0 == node_type) {
                Some(g) if g.1 > 0 => {
                    g.1 -= 1;
                    Ok(())
                }
                Some(&mut (_, _, Some(retry_at))) => Err(retry_at),
                _ => {
                    // Not known yet. Taken as given, unless the limiter refused this type before and isn't guessed
                    // to have room again: then the refusal is taken as given, and the limiter is asked to say so.
                    let taken = ctx.asked.iter().filter(|ty| *ty == node_type).count() as u32;
                    let room = ctx.rt.guesses.iter().find(|g| g.ty == node_type).is_none_or(|g| if g.by_release { g.credit > taken } else { ctx.now >= g.until });
                    if room {
                        ctx.asked.push(node_type.to_string());
                        return Some(Some(node_type.to_string()));
                    }
                    ctx.probed.push(node_type.to_string());
                    ctx.refused.insert(node_type.to_string());
                    return None;
                }
            }
        } else {
            limiter.acquire(&ctx.st.scope, node_type)
        };
        match got {
            Ok(()) => {
                ctx.acquired.push(node_type.to_string());
                Some(Some(node_type.to_string()))
            }
            Err(retry_at) => {
                ctx.refused.insert(node_type.to_string());
                ctx.rt.limiter_at = Some(ctx.rt.limiter_at.map_or(retry_at, |at| at.min(retry_at)));
                None
            }
        }
    }

    fn push_call(&mut self, ctx: &mut Ctx, step: usize, input: &Value, slot: Option<String>) {
        let s = ctx.st.step(step);
        let p = &ctx.st.plan.nodes[s.plan];
        let req = StepRequest {
            run: ctx.run.clone(),
            step: s.id.to_string(),
            node: ctx.st.plan.node_value(s.plan, &ctx.st.graph),
            input: input.as_object().cloned().unwrap_or_default(),
            key: s.key(&ctx.run),
            attempt: s.attempt,
            deadline: s.started_at + p.timeout_ms,
            scope: ctx.st.scope.clone(),
            actor: ctx.st.actor.clone(),
            resume: s.resume.as_deref().cloned(),
            trace: ctx.st.trace.clone(),
        };
        self.calls_made += 1;
        ctx.rt.inflight.insert(s.id.to_string(), (s.run_seq, self.calls_made));
        ctx.calls.push(Call { id: self.calls_made, step: s.id.to_string(), run_seq: s.run_seq, req, slot });
    }

    // ---------- data inputs ----------

    fn resolve_input(&mut self, ctx: &mut Ctx, node: usize, scope: &str) -> Result<Resolved> {
        let plan = ctx.st.plan.clone();
        let p = &plan.nodes[node];
        let mut out = Resolved::default();
        let graph = ctx.st.graph.clone();
        let values = field(&graph["nodes"][node], "values").and_then(Value::as_object);
        let mut input = values.cloned().unwrap_or_default();
        let mut wired: Vec<&str> = Vec::new();
        for (port, wires) in &p.data_in {
            let mut found = false;
            for w in wires {
                match self.read_wire(ctx, w, scope)? {
                    Read::None => continue,
                    Read::Blocked => out.blocked = true,
                    Read::Failed(error) => {
                        out.error.get_or_insert(format!("input {port}: {error}"));
                    }
                    Read::Has(v) => {
                        input.insert(port.clone(), v);
                        wired.push(port.as_str());
                    }
                }
                found = true;
                break;
            }
            if let (false, Some(default)) = (found, wires.iter().find_map(|w| w.default.as_ref())) {
                input.insert(port.clone(), default.clone());
                wired.push(port.as_str());
            }
        }
        if out.blocked || out.error.is_some() {
            return Ok(out);
        }
        for (k, v) in values.into_iter().flatten() {
            // A value with {{ port }} in a text of it, unless a wire gave this port its value. TS asks whether the
            // input is still the typed value itself: a wire's text that equals it is, an equal object or list isn't.
            let typed = if v.is_string() { input.get(k) == Some(v) } else { !wired.contains(&k.as_str()) };
            if typed && has_template(v) {
                let filled = fill(v, &input, k);
                input.insert(k.clone(), filled);
            }
        }
        if let Some(missing) = p.required.iter().find(|r| input.get(*r).is_none_or(Value::is_null)) {
            out.error = Some(format!("missing input {missing}"));
            return Ok(out);
        }
        js_key_order(&mut input);
        out.input = Value::Object(input);
        Ok(out)
    }

    fn read_wire(&mut self, ctx: &mut Ctx, w: &DataWire, scope: &str) -> Result<Read> {
        if w.kind == WireKind::State {
            return Ok(Read::Has(match ctx.st.fields.get(&w.port) {
                None => ctx.st.plan.field(&w.port).map_or(Value::Null, |f| f.1.clone()),
                Some(v) if is_blob_ref(v) => (*self.get_json(&blob_ref(v))?).clone(),
                Some(v) => v.clone(),
            }));
        }
        let Some(src) = w.src.filter(|_| w.depth >= 0) else { return Ok(Read::None) };
        let plan = ctx.st.plan.clone();
        let at = scope_at(scope, w.depth);
        let id = match w.kind {
            WireKind::Iter => at.to_string(),
            _ if w.depth == 0 => plan.nodes[src].id.clone(),
            _ => join(at, ".", &plan.nodes[src].id),
        };
        if plan.nodes[src].kind == NodeKind::Value {
            if ctx.st.find(&id).is_none() {
                self.pull(ctx, &id, src)?;
            }
            match ctx.st.find(&id) {
                None => return Ok(Read::Blocked),
                Some(step) if step.open => return Ok(Read::Blocked),
                Some(step) if step.phase == Phase::Failed => return Ok(Read::Failed(format!("{id} failed: {}", step.error.as_deref().unwrap_or("")))),
                _ => {}
            }
        }
        let Some(stored) = ctx.st.find(&id).filter(|s| !s.open).and_then(|s| s.outputs.clone()) else { return Ok(Read::None) };
        let outputs = self.record(&ctx.run, Some(&stored))?;
        Ok(outputs.as_object().and_then(|o| o.get(&w.port)).map_or(Read::None, |v| Read::Has(v.clone())))
    }

    /// Start a value node's step because a reader needs it.
    fn pull(&mut self, ctx: &mut Ctx, id: &str, node: usize) -> Result<()> {
        let plan = ctx.st.plan.clone();
        let r = self.resolve_input(ctx, node, scope_of(id))?;
        if r.blocked {
            return Ok(());
        }
        if let Some(message) = r.error {
            // A value's step is made by its start (nothing made it ready), so it starts, with no input, and fails.
            let (key, attempt) = fresh_key(&ctx.st, id);
            self.emit(ctx, Body::StepStarted { step: id.into(), node: plan.nodes[node].id.clone(), input: Rc::new(json!({})), key, attempt })?;
            return self.fail_final(ctx, ctx.st.by_id[id], &message, None, STEP_FAILED);
        }
        let resource = plan.nodes[node].resource.clone();
        // a resource's value node is its full name, made here: no host is asked, so it takes no slot
        let slot = match resource {
            Some(_) => None,
            None => match self.acquire(ctx, &plan.nodes[node].type_name) {
                Some(slot) => slot,
                None => return Ok(()),
            },
        };
        ctx.progress = true;
        let input = Rc::new(r.input);
        let stored = self.stored_rc(&input)?;
        let (key, attempt) = fresh_key(&ctx.st, id);
        self.emit(ctx, Body::StepStarted { step: id.into(), node: plan.nodes[node].id.clone(), input: stored, key, attempt })?;
        let step = ctx.st.by_id[id];
        let Some(r) = resource else {
            self.push_call(ctx, step, &input, slot);
            return Ok(());
        };
        let named: std::result::Result<String, String> = r.name_from(&input);
        match named {
            Ok(name) => {
                let mut outputs = Obj::new();
                outputs.insert(json_name(r.vars().last().copied().unwrap_or("")), name.into());
                self.close_done(ctx, step, Value::Object(outputs), "", None)
            }
            Err(message) => self.fail_final(ctx, step, &message, None, STEP_FAILED),
        }
    }

    // ---------- closing a step ----------

    /// Close a step as done: its entry, then a state_set for each state field wired to one of its outputs.
    fn close_done(&mut self, ctx: &mut Ctx, step: usize, outputs: Value, port: &str, next: Option<Vec<String>>) -> Result<()> {
        let s = ctx.st.step(step);
        let id = s.id.to_string();
        let sets = if port.is_empty() { vec![] } else { ctx.st.plan.nodes[s.plan].state_sets.clone() };
        let next = next.unwrap_or_else(|| next_of(&ctx.st, step, port));
        let outputs = Rc::new(outputs);
        let stored = self.stored_rc(&outputs)?;
        self.emit(ctx, Body::StepDone { step: id, outputs: stored, port: port.into(), next })?;
        ctx.closers.push(step);
        ctx.progress = true;
        for set in sets {
            let Some(value) = outputs.get(&set.port) else { continue };
            let stored = self.stored(value)?;
            self.emit(ctx, Body::StateSet { field: set.field.clone(), value: stored })?;
            if set.shared {
                ctx.shared.retain(|(field, _)| *field != set.field);
                ctx.shared.push((set.field, value.clone()));
            }
        }
        Ok(())
    }

    fn fail_attempt(&mut self, ctx: &mut Ctx, step: usize, message: &str, retryable: bool, unknown_outcome: bool, code: &str) -> Result<()> {
        let now = ctx.now;
        let s = ctx.st.step(step);
        let (id, attempt, used) = (s.id.clone(), s.attempt, (s.attempt - s.budget_base) as f64);
        let failed = |then| Body::StepFailed { step: id.to_string(), attempt, message: message.into(), then };
        ctx.progress = true;
        if unknown_outcome {
            self.emit(ctx, failed(Then::Ask { ask: true }))?;
            let wait = WaitSpec { on: "answer".into(), matching: Some(json!({ "name": "answer", "where": { "step": id } })), timeout: Some(ASK_TIMEOUT.into()), until: None, job: None };
            self.emit(ctx, Body::StepWaiting { step: id.to_string(), wait, deadline: Some(now + ASK_MS) })?;
            return self.offer_pending(ctx, step);
        }
        if let Some(retry) = ctx.st.plan.nodes[s.plan].retry.as_ref().filter(|r| retryable && used < r.max) {
            let retry_at = now + js_round((retry.initial * retry.backoff.powf(used - 1.0)).min(retry.max_interval));
            ctx.due_now |= retry_at <= now;
            return self.emit(ctx, failed(Then::Retry { retry_at }));
        }
        self.fail_final(ctx, step, message, None, code)
    }

    /// Failed for good: the `failed` port if it is wired, nothing more for a side step or a value, else the run fails.
    fn fail_final(&mut self, ctx: &mut Ctx, step: usize, message: &str, attempt: Option<u32>, code: &str) -> Result<()> {
        let s = ctx.st.step(step);
        let id = s.id.clone();
        let wired = !ctx.st.plan.nodes[s.plan].targets("failed").is_empty();
        let then = if wired || s.side.is_some() || s.pulled { Then::Port { port: "failed".into(), next: next_of(&ctx.st, step, "failed") } } else { Then::RunFails { run_fails: true } };
        let run_fails = matches!(then, Then::RunFails { .. });
        ctx.progress = true;
        self.emit(ctx, Body::StepFailed { step: id.to_string(), attempt: attempt.unwrap_or(s.attempt), message: message.into(), then })?;
        if run_fails {
            return self.end_run(ctx, "failed", Some(format!("{id}: {message}")), Some(code));
        }
        ctx.closers.push(step);
        Ok(())
    }

    fn end_run(&mut self, ctx: &mut Ctx, status: &str, reason: Option<String>, code: Option<&str>) -> Result<()> {
        let jobs: Vec<_> = ctx
            .st
            .waiting
            .keys()
            .filter_map(|i| {
                let step = ctx.st.step(*i);
                step.wait.as_ref()?.job.clone().map(|job| Cancel { step: step.id.to_string(), job, key: step.key(&ctx.run) })
            })
            .collect();
        for c in jobs {
            self.emit(ctx, Body::JobCancelRequested { step: c.step.clone(), job: c.job.clone() })?;
            ctx.cancels.push(c);
        }
        let fields = &ctx.st.plan.fields;
        let outputs = (status == "done" && !fields.is_empty())
            .then(|| fields.iter().map(|(name, default, _)| (name.clone(), ctx.st.fields.get(name).filter(|v| !v.is_null()).unwrap_or(default).clone())).collect());
        self.emit(ctx, Body::RunEnded { status: status.into(), reason, outputs, code: code.map(String::from) })?;
        ctx.progress = true;
        // Calls this transaction queued before the run ended are not made, and their slots go back. Answers still on
        // their way are dropped when they come; nothing waits for them.
        self.unmake(ctx);
        ctx.rt.inflight.clear();
        Ok(())
    }

    // ---------- Joins and For each: what a close may set off ----------

    fn settle(&mut self, ctx: &mut Ctx) -> Result<()> {
        let plan = ctx.st.plan.clone();
        let mut at = 0;
        loop {
            if !ctx.st.joins.is_empty() && ctx.closers.len() > at {
                // By slot, and the count read each time: a Join that closes can make the next one ready (as a JS Map's loop sees it).
                let mut i = 0;
                while i < ctx.st.joins.slots() {
                    i += 1;
                    let Some((jid, rec)) = ctx.st.joins.slot(i - 1) else { continue };
                    let p = &plan.nodes[plan.by_id[jid.rsplit('.').next().unwrap_or(jid)]];
                    let place = scope_of(jid);
                    let ready = || !ctx.st.open_steps.keys().any(|s| p.upstream.contains(&ctx.st.step(*s).plan) && ctx.st.step(*s).counts_in(place));
                    if !rec.ports.is_empty() && (p.join_any || ready()) {
                        let jid = jid.clone();
                        let (key, attempt) = fresh_key(&ctx.st, &jid);
                        self.emit(ctx, Body::StepStarted { step: jid.clone(), node: p.id.clone(), input: Rc::new(json!({})), key, attempt })?;
                        let step = ctx.st.by_id[&*jid];
                        self.close_done(ctx, step, json!({ "arrived": ctx.st.step(step).arrived.clone().unwrap_or_default() }), "then", None)?;
                    }
                }
            }
            let until = ctx.closers.len();
            if at >= until {
                break;
            }
            while at < until {
                self.walk_up(ctx, ctx.closers[at])?;
                at += 1;
                if ended(ctx) {
                    return Ok(());
                }
            }
        }
        ctx.closers.clear();
        Ok(())
    }

    /// `closer` just closed: did that finish its iteration? Then start the next one, or finish the For each.
    fn walk_up(&mut self, ctx: &mut Ctx, closer: usize) -> Result<()> {
        let c = ctx.st.step(closer);
        let scope = c.target_scope().to_string();
        if c.pulled || scope.is_empty() || c.side.as_ref().is_some_and(|side| scope.len() <= side.len()) || ctx.st.open_in(&scope) || ctx.finished.contains(&scope) {
            return Ok(());
        }
        let inst = &scope[..scope.rfind('[').unwrap_or(0)];
        let Some(fe) = ctx.st.by_id.get(inst).copied().filter(|fe| ctx.st.step(*fe).phase == Phase::Running) else { return Ok(()) };
        ctx.finished.insert(scope.clone());
        let items = self.items_of(ctx, fe)?;
        let started = ctx.st.step(fe).iter_started;
        if started < items.len() {
            self.start_iteration(ctx, fe, started, &items)
        } else if !ctx.st.open_in(inst) {
            self.finish_for_each(ctx, fe, items.len())
        } else {
            Ok(())
        }
    }

    fn items_of(&mut self, ctx: &mut Ctx, fe: usize) -> Result<Rc<Vec<Value>>> {
        if let Some(items) = &ctx.st.step(fe).items {
            return Ok(items.clone());
        }
        let input = self.record(&ctx.run, ctx.st.step(fe).input.clone().as_ref())?;
        let items = Rc::new(input.get("items").and_then(Value::as_array).cloned().unwrap_or_default());
        ctx.st.step_mut(fe).items = Some(items.clone());
        Ok(items)
    }

    fn start_iteration(&mut self, ctx: &mut Ctx, fe: usize, i: usize, items: &[Value]) -> Result<()> {
        let s = ctx.st.step(fe);
        let id = join(&s.id, "[", &join(&i.to_string(), "]", ""));
        let key = step_key(&ctx.run, &id, ctx.st.reset_counts.get(&id).copied().unwrap_or(0));
        let node = ctx.st.plan.nodes[s.plan].id.clone();
        self.emit(ctx, Body::StepStarted { step: id.clone(), node, input: Rc::new(json!({ "index": i })), key, attempt: 1 })?;
        self.close_done(ctx, ctx.st.by_id[&*id], json!({ "item": items.get(i), "index": i }), "each", None)
    }

    fn finish_for_each(&mut self, ctx: &mut Ctx, fe: usize, count: usize) -> Result<()> {
        let s = ctx.st.step(fe);
        let plan = &ctx.st.plan;
        let collects = plan.nodes[s.plan].collects.iter().map(|c| if s.scope().is_empty() { plan.nodes[*c].id.clone() } else { format!("{}.{}", s.scope(), plan.nodes[*c].id) });
        let mut next: Vec<String> = collects.filter(|id| !ctx.st.by_id.contains_key(id.as_str())).collect();
        for id in next_of(&ctx.st, fe, "done") {
            if !next.contains(&id) {
                next.push(id);
            }
        }
        self.close_done(ctx, fe, json!({ "count": count }), "done", Some(next))
    }

    // ---------- flow nodes ----------

    fn run_flow(&mut self, ctx: &mut Ctx, step: usize, input: &Value, collect_result: bool) -> Result<()> {
        let now = ctx.now;
        let plan = ctx.st.plan.clone();
        let s = ctx.st.step(step).clone();
        let p = &plan.nodes[s.plan];
        match p.flow {
            Some(Flow::Router) => {
                let value = input.get("value");
                let port = p.routes.iter().find(|r| route_matches(value, r.1.as_ref())).map_or("else", |r| &r.0);
                self.close_done(ctx, step, json!({ "value": value, "route": port }), port, None)
            }
            Some(Flow::Parallel) => self.close_done(ctx, step, json!({}), "*", None),
            Some(Flow::Join) => self.close_done(ctx, step, json!({ "arrived": s.arrived.unwrap_or_default() }), "then", None),
            Some(Flow::ForEach) => {
                // Nothing to go through (no items, or null: a record's list field nobody has set) is an empty list.
                let none = Vec::new();
                let items = match input.get("items") {
                    None | Some(Value::Null) => &none,
                    Some(v) => match v.as_array() { Some(a) => a, None => return self.fail_final(ctx, step, "items is not a list", None, STEP_FAILED) },
                };
                if items.len() > MAX_ITEMS {
                    return self.fail_final(ctx, step, &format!("items has {} entries; the most is {MAX_ITEMS}", items.len()), None, "too_many_items");
                }
                // The list is held while the For each runs, so its size is capped: big items go as references.
                if json_over(&input["items"], self.o.max_items_bytes) {
                    let message = format!(
                        "items_too_big: items is over {}; a For each holds its whole list while it runs. Pass references (ids, keys or URLs) as the items and load each one in the step that uses it.",
                        size_text(self.o.max_items_bytes)
                    );
                    return self.fail_final(ctx, step, &message, None, "items_too_big");
                }
                ctx.st.step_mut(step).items = Some(Rc::new(items.clone()));
                if items.is_empty() {
                    return self.finish_for_each(ctx, step, 0);
                }
                (0..p.concurrency.min(items.len())).try_for_each(|i| self.start_iteration(ctx, step, i, items))
            }
            Some(Flow::Collect) if !collect_result => self.close_done(ctx, step, json!({ "value": input.get("value") }), "", None),
            Some(Flow::Collect) => {
                let around = p.chain.last().map_or("", String::as_str);
                let inst = if s.scope().is_empty() { around.to_string() } else { format!("{}.{around}", s.scope()) };
                let mut list = Vec::new();
                for i in 0..ctx.st.find(&inst).map_or(0, |fe| fe.iter_started) {
                    let Some(outputs) = ctx.st.find(&format!("{inst}[{i}].{}", p.id)).filter(|a| a.phase == Phase::Done).and_then(|a| a.outputs.clone()) else { continue };
                    list.push(self.record(&ctx.run, Some(&outputs))?.get("value").cloned().unwrap_or(Value::Null));
                }
                let count = list.len();
                self.close_done(ctx, step, json!({ "list": list, "count": count }), "then", None)
            }
            Some(Flow::Wait) => {
                let (wait, deadline);
                if let Some(event) = input.get("event").and_then(Value::as_str) {
                    let Some(ms) = parse_duration(input.get("timeout")) else { return self.fail_final(ctx, step, "a wait on an event needs a timeout", None, STEP_FAILED) };
                    let mut matching = json!({ "name": event });
                    if let Some(w) = input.get("where").filter(|w| w.is_object()) {
                        matching["where"] = w.clone();
                    }
                    wait = WaitSpec { on: "event".into(), matching: Some(matching), timeout: input["timeout"].as_str().map(String::from), until: None, job: None };
                    deadline = now + ms.min(MAX_WAIT_MS);
                } else {
                    let until = match input.get("until") {
                        Some(Value::Number(n)) => n.as_f64(),
                        Some(Value::String(text)) => date_parse(text),
                        _ => parse_duration(input.get("duration")).map(|ms| now + ms),
                    };
                    let Some(until) = until.filter(|u| u.is_finite()) else { return self.fail_final(ctx, step, "a wait needs a duration, an until or an event", None, STEP_FAILED) };
                    deadline = until.min(now + MAX_WAIT_MS);
                    wait = WaitSpec { on: "time".into(), matching: None, timeout: None, until: Some(deadline), job: None };
                }
                let on_event = wait.on == "event";
                self.emit(ctx, Body::StepWaiting { step: s.id.to_string(), wait, deadline: Some(deadline) })?;
                if deadline <= now {
                    ctx.due_now = true;
                } else if on_event {
                    self.offer_pending(ctx, step)?;
                }
                Ok(())
            }
            None => Ok(()),
        }
    }

    // ---------- host answers ----------

    fn handle_result(&mut self, ctx: &mut Ctx, step_id: &str, run_seq: u64, res: &Value) -> Result<()> {
        let now = ctx.now;
        let Some(&step) = ctx.st.by_id.get(step_id) else { return Ok(()) };
        let s = ctx.st.step(step);
        if s.phase != Phase::Running || s.run_seq != run_seq {
            return Ok(()); // stale: timed out, reset, or answered already
        }
        let text = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).map(String::from);
        if ended(ctx) {
            // The run ended while this was at the host. A job it started must still be told to stop.
            if let Some(job) = res.get("wait").filter(|w| w.is_object()).and_then(|w| text(w, "job")) {
                let key = s.key(&ctx.run);
                self.emit(ctx, Body::JobCancelRequested { step: step_id.into(), job: job.clone() })?;
                ctx.cancels.push(Cancel { step: step_id.into(), job, key });
            }
            return Ok(());
        }
        let fail = |eng: &mut Engine, ctx: &mut Ctx, message: &str| eng.fail_final(ctx, step, message, None, STEP_FAILED);
        if let Some(done) = res.as_object().and_then(|r| r.get("done")).filter(|d| d.is_object() || d.is_null()) {
            let outputs = match done.get("outputs") {
                None | Some(Value::Null) => json!({}),
                Some(o) if o.is_object() => o.clone(),
                Some(o) => json!({ "value": o }),
            };
            // A value node has no execution outputs: its port is always "".
            let port = if ctx.st.plan.nodes[s.plan].kind == NodeKind::Value { "" } else { done.get("port").and_then(Value::as_str).unwrap_or("then") };
            self.close_done(ctx, step, outputs, port, None)
        } else if let Some(w) = res.get("wait").filter(|w| w.is_object()) {
            let on = w.get("on").and_then(Value::as_str).unwrap_or("");
            let (wait, deadline);
            if on == "time" {
                let Some(until) = w.get("until").and_then(Value::as_f64) else { return fail(self, ctx, "a wait on time needs until") };
                deadline = until.min(now + MAX_WAIT_MS);
                wait = WaitSpec { on: on.into(), matching: None, timeout: None, until: Some(deadline), job: None };
            } else if matches!(on, "answer" | "event" | "job") {
                let Some(ms) = parse_duration(w.get("timeout")) else { return fail(self, ctx, &format!("a wait on {on} needs a timeout")) };
                let matching = match (w.get("match").filter(|m| m.is_object() && m["name"].is_string()), on, text(w, "job")) {
                    (Some(m), ..) => m.clone(),
                    (None, "answer", _) => json!({ "name": "answer", "where": { "step": step_id } }),
                    (None, "job", Some(job)) => json!({ "name": "job.done", "where": { "job": job } }),
                    (None, "job", None) => return fail(self, ctx, "a wait on a job needs its job id"),
                    _ => return fail(self, ctx, "a wait on an event needs a match"),
                };
                wait = WaitSpec { on: on.into(), matching: Some(matching), timeout: text(w, "timeout"), until: None, job: text(w, "job") };
                deadline = now + ms.min(MAX_WAIT_MS);
            } else {
                return fail(self, ctx, &format!("unknown wait: {}", w.get("on").map_or("undefined".into(), to_json)));
            }
            ctx.progress = true;
            self.emit(ctx, Body::StepWaiting { step: step_id.into(), wait, deadline: Some(deadline) })?;
            if deadline <= now {
                ctx.due_now = true;
            } else if on != "time" {
                self.offer_pending(ctx, step)?;
            }
            Ok(())
        } else if let Some(f) = res.get("failed").filter(|f| f.is_object()) {
            let message = text(f, "message").unwrap_or("failed".into());
            self.fail_attempt(ctx, step, &message, f.get("retryable") != Some(&Value::Bool(false)), f.get("unknownOutcome") == Some(&Value::Bool(true)), STEP_FAILED)
        } else {
            fail(self, ctx, "the host gave no result")
        }
    }

    // ---------- signals ----------

    /// The first waiting step this signal matches takes it.
    fn deliver(&mut self, ctx: &mut Ctx, signal: &Signal) -> Result<()> {
        let found = ctx.st.waiting.keys().copied().find(|step| matches(ctx.st.step(*step), signal));
        found.map_or(Ok(()), |step| self.take(ctx, step, signal.clone()))
    }

    /// A step that starts waiting first looks through the untaken signals, oldest first.
    fn offer_pending(&mut self, ctx: &mut Ctx, step: usize) -> Result<()> {
        let found = ctx.st.signals.iter().find(|s| matches(ctx.st.step(step), &s.1)).map(|s| s.1.clone());
        found.map_or(Ok(()), |signal| self.take(ctx, step, signal))
    }

    fn take(&mut self, ctx: &mut Ctx, step: usize, signal: Signal) -> Result<()> {
        let s = ctx.st.step(step).clone();
        ctx.progress = true;
        self.emit(ctx, Body::SignalTaken { signal_id: signal.id.clone(), step: s.id.to_string() })?;
        let payload = signal.payload.unwrap_or(Value::Null);
        if s.phase == Phase::Asking {
            match payload["decision"].as_str() {
                Some("retry") => {
                    if !self.start_attempt(ctx, step)? {
                        // The refusal's time goes in the entry: a guessed refusal has none yet.
                        ctx.inexact |= !ctx.probed.is_empty();
                        let retry_at = ctx.rt.limiter_at.unwrap_or(ctx.now);
                        self.emit(ctx, Body::StepFailed { step: s.id.to_string(), attempt: s.attempt, message: s.error.unwrap_or_default(), then: Then::Retry { retry_at } })?;
                    }
                    Ok(())
                }
                Some("skip") => self.close_done(ctx, step, payload.get("outputs").filter(|o| o.is_object()).cloned().unwrap_or(json!({})), "then", None),
                _ => self.fail_final(ctx, step, s.error.as_deref().unwrap_or("failed"), None, STEP_FAILED),
            }
        } else if s.flow == Some(Flow::Wait) {
            self.close_done(ctx, step, json!({ "payload": payload, "signal": signal.id }), "then", None)
        } else {
            let input = self.record(&ctx.run, s.input.as_ref())?; // running again, with resume {signal}
            self.push_call(ctx, step, &input, None);
            Ok(())
        }
    }

    // ---------- the API ----------

    pub fn start(&mut self, mut req: StartRequest) -> Result<Started> {
        if !req.graph.is_object() {
            return Err(Error::Invalid("start needs a scope and a graph".into()));
        }
        let mut run = self.d.ids.run();
        if let Some(key) = &req.start_key {
            let holder = self.d.store.claim_start_key(&req.scope, key, &run)?;
            if holder != run && self.d.store.last_seq(&holder)? > 0 {
                // The run exists. Wake it too: if its first start died right after writing, this carries it on.
                self.wake(&holder)?;
                return Ok(Started { run: holder, existing: true });
            }
            run = holder; // its first start died before writing anything: this one takes its place
        }
        let mut existing = self.d.store.last_seq(&run)? > 0;
        if !existing {
            js_normalise(&mut req.graph);
            let mut input = req.input.take().unwrap_or(Value::Null);
            js_normalise(&mut input);
            let rt = self.take_runtime(&run);
            let now = rt.now.unwrap_or_else(|| self.d.clock.now());
            self.keep_runtime(&run, rt);
            let stored = self.stored(&input)?;
            let mut first = Entry {
                seq: 1,
                at: now,
                body: Body::RunStarted {
                    format: JOURNAL_FORMAT,
                    run: run.clone(),
                    scope: req.scope.clone(),
                    workflow: req.workflow.clone().filter(|w| !w.is_empty()),
                    trace: req.trace,
                    graph: Rc::new(req.graph),
                    input: stored,
                    start_key: req.start_key,
                    actor: req.actor,
                    node_types: Obj::new(),
                },
            };
            let mut st = None;
            let host = &self.d.host;
            apply(&mut st, &first, &|name| host.node_type(name))?;
            let mut st = st.expect("run_started makes a state");
            st.node_types = st.plan.node_types.clone();
            if let Body::RunStarted { node_types, .. } = &mut first.body {
                *node_types = st.node_types.clone();
            }
            let rt = Runtime { timer_at: None, ..self.take_runtime(&run) };
            let mut ctx = self.new_ctx(&run, rt, st);
            (ctx.now, ctx.out) = (now, vec![first]);
            let written = self.begin(&mut ctx, &input).and_then(|walk| self.finish(&mut ctx, walk));
            if matches!(written, Err(Error::Parked)) {
                self.parked.insert(run, Parked { ctx, flown: vec![], batch: None });
                return Err(Error::Parked);
            }
            if written.is_err() {
                self.drop_grants(&mut ctx);
            }
            let rt = self.settle_ctx(ctx, written.is_ok());
            self.keep_runtime(&run, rt);
            let drained = self.drain();
            match written {
                Err(Error::JournalConflict { .. }) => existing = true, // another start with the same key wrote first
                other => drained.and(other.and_then(|failure| failure.map_or(Ok(()), Err)))?,
            }
        }
        if existing {
            self.wake(&run)?;
        }
        Ok(Started { run, existing })
    }

    /// A new run's first entries: its "every run" state, then the event node's step. Ok(false): the graph can't run.
    fn begin(&mut self, ctx: &mut Ctx, input: &Value) -> Result<bool> {
        let plan = ctx.st.plan.clone();
        if let Some(error) = &plan.error {
            self.end_run(ctx, "failed", Some(error.clone()), Some("graph_invalid"))?;
            return Ok(false);
        }
        if plan.fields.iter().any(|f| f.2) {
            let shared = self.d.store.get_shared_state(&ctx.st.scope, &ctx.st.workflow)?;
            for (name, _, _) in plan.fields.iter().filter(|f| f.2) {
                if let Some(value) = shared.get(name) {
                    let stored = self.stored(value)?;
                    self.emit(ctx, Body::StateSet { field: name.clone(), value: stored })?;
                }
            }
        }
        let event = &plan.nodes[plan.event.expect("a plan with no error has its event")].id;
        self.emit(ctx, Body::StepStarted { step: event.clone(), node: event.clone(), input: Rc::new(json!({})), key: format!("{}/{event}", ctx.run), attempt: 1 })?;
        let outputs = if input.is_object() { input.clone() } else { json!({ "value": input }) };
        self.close_done(ctx, ctx.st.by_id[event.as_str()], outputs, "then", None)?;
        Ok(true)
    }

    pub fn signal(&mut self, run: &str, mut signal: Signal) -> Result<()> {
        signal.payload.as_mut().map(js_normalise);
        self.call(run, &mut |eng, ctx| {
            let ctx = ctx.ok_or_else(|| Error::NotFound(format!("no run {run}")))?;
            if ended(ctx) || ctx.st.seen.contains(&signal.id) {
                return Ok(());
            }
            eng.emit(ctx, Body::SignalReceived { signal: signal.clone() })?;
            eng.deliver(ctx, &signal)
        })
    }

    pub fn cancel(&mut self, run: &str, reason: &str) -> Result<()> {
        self.call(run, &mut |eng, ctx| {
            let ctx = ctx.ok_or_else(|| Error::NotFound(format!("no run {run}")))?;
            if ended(ctx) {
                Ok(())
            } else {
                eng.end_run(ctx, "cancelled", Some(reason.into()), None)
            }
        })
    }

    /// The timer fired, or a process restarted: replay the journal and carry on. Safe to call any time.
    pub fn wake(&mut self, run: &str) -> Result<()> {
        self.call(run, &mut |_, ctx| {
            ctx.map(|ctx| ctx.rt.timer_at = None); // the timer fired, or we don't know: look at every deadline
            Ok(())
        })
    }

    /// The answer to a `run_step` that returned None. A stale one (its attempt timed out, the run ended) is dropped.
    pub fn answer(&mut self, run: &str, step: &str, run_seq: u64, result: Value) -> Result<()> {
        self.answer_all(run, vec![(step.to_string(), run_seq, result)])
    }

    /// Answers that came together: journaled in one append, in the order given (the order their steps started), as
    /// the answers a host gives at once are.
    pub fn answer_all(&mut self, run: &str, mut answers: Vec<(String, u64, Value)>) -> Result<()> {
        if self.parked.contains_key(run) {
            return Err(Error::Parked);
        }
        answers.iter_mut().for_each(|a| js_normalise(&mut a.2));
        let mut rt = self.take_runtime(run);
        let mut slots = Vec::new();
        for (step, run_seq, _) in &answers {
            if let Some(i) = rt.held.iter().position(|h| h.0 == *step && h.1 == *run_seq) {
                slots.push(rt.held.remove(i).2);
            }
        }
        let scope = rt.st.as_ref().map(|st| st.scope.clone()).unwrap_or_default();
        self.keep_runtime(run, rt);
        self.release(&scope, &slots);
        if let Some(rt) = self.runtimes.get_mut(run) {
            rt.gave_back(&slots);
        }
        let res = self.transact(run, false, &mut |eng, ctx| {
            let Some(ctx) = ctx else { return Ok(()) };
            answers.iter().try_for_each(|(step, run_seq, result)| eng.handle_result(ctx, step, *run_seq, result))
        });
        if let (Err(Error::Parked), Some(parked)) = (&res, self.parked.get_mut(run)) {
            parked.flown.extend(answers.iter().map(|a| (a.0.clone(), a.1)));
        }
        if let Some(rt) = self.runtimes.get_mut(run) {
            for (step, run_seq, _) in &answers {
                if rt.inflight.get(step).is_some_and(|f| f.0 == *run_seq) {
                    rt.inflight.remove(step);
                }
            }
        }
        let drained = self.drain();
        res.and(drained)
    }

    /// Is this engine still waiting for the host's answer to this call?
    pub fn in_flight(&self, run: &str, step: &str, run_seq: u64) -> bool {
        let of = |rt: &Runtime| rt.inflight.get(step).is_some_and(|f| f.0 == run_seq);
        self.parked.get(run).map(|p| &p.ctx.rt).or(self.runtimes.get(run)).is_some_and(of) && !self.parked.get(run).is_some_and(|p| p.flown.iter().any(|f| f.0 == step && f.1 == run_seq))
    }

    /// The limiter slots held by calls the host hasn't answered: step, node type.
    pub fn held(&self, run: &str) -> Vec<(String, String)> {
        self.parked.get(run).map(|p| &p.ctx.rt).or(self.runtimes.get(run)).map_or(vec![], |rt| rt.held.iter().map(|h| (h.0.clone(), h.2.clone())).collect())
    }

    /// The run's index row from its journal alone (after a crash the stored row may be behind). None: no such run.
    pub fn index_row(&mut self, run: &str) -> Result<Option<RunIndexRow>> {
        let mut rt = self.take_runtime(run);
        let loaded = self.load(run, &mut rt, true);
        let row = rt.st.as_ref().map(|st| st.index_row());
        self.keep_runtime(run, rt);
        loaded.map(|_| row)
    }

    pub fn retry_step(&mut self, run: &str, step: &str, actor: Option<Value>) -> Result<()> {
        self.call(run, &mut |eng, ctx| {
            let ctx = ctx.ok_or_else(|| Error::NotFound(format!("no run {run}")))?;
            let phase = ctx.st.find(step).ok_or_else(|| Error::NotFound(format!("run {run} has no step {step}")))?.phase;
            if !matches!(phase, Phase::Failed | Phase::TimedOut | Phase::Asking) {
                return Err(Error::Conflict(format!("step {step} hasn't failed: it is {}", phase.name())));
            }
            eng.emit(ctx, Body::StepReset { step: step.into(), by: "retry".into(), actor: actor.clone() })
        })
    }

    pub fn reset_to_node(&mut self, run: &str, node: &str, actor: Option<Value>) -> Result<()> {
        self.call(run, &mut |eng, ctx| {
            let ctx = ctx.ok_or_else(|| Error::NotFound(format!("no run {run}")))?;
            let p = ctx.st.plan.node(node).ok_or_else(|| Error::NotFound(format!("run {run} has no node {node}")))?;
            if let Some(outer) = p.chain.first() {
                return Err(Error::Invalid(format!("{node} is inside a For each: reset to {outer} instead")));
            }
            if ctx.st.find(node).is_none() {
                return Err(Error::Conflict(format!("{node} hasn't run yet")));
            }
            eng.emit(ctx, Body::StepReset { step: node.into(), by: "reset".into(), actor: actor.clone() })
        })
    }

    // ---------- a limiter that answers after the call ----------

    /// The slots the run's parked transaction asks the limiter for, by node type in the order first asked, with how
    /// many. Empty: nothing is parked.
    pub fn asked(&self, run: &str) -> Vec<(String, u32)> {
        self.parked.get(run).map_or(vec![], |p| Self::asks_of(&p.ctx).into_iter().map(|(ty, taken, probe)| (ty, taken + probe as u32)).collect())
    }
    /// Per node type: the slots the transaction took as given, and whether it took a refusal of the next as given.
    fn asks_of(ctx: &Ctx) -> Vec<(String, u32, bool)> {
        let mut out: Vec<(String, u32, bool)> = Vec::new();
        for (ty, probe) in ctx.asked.iter().map(|ty| (ty, false)).chain(ctx.probed.iter().map(|ty| (ty, true))) {
            let at = out.iter().position(|o| o.0 == *ty).unwrap_or_else(|| {
                out.push((ty.clone(), 0, false));
                out.len() - 1
            });
            if probe {
                out[at].2 = true;
            } else {
                out[at].1 += 1;
            }
        }
        out
    }

    /// What the limiter said of the slots `asked` lists: per node type, how many it gave (the first so many, in the
    /// order asked) and, if it refused the next, the time to try again.
    /// - Ok(true): written, as an engine that asked slot by slot would have written it.
    /// - Ok(false): nothing is written (the limiter gave more or fewer than the transaction was worked out with, or
    ///   another writer got to the journal first). Make the call that parked again, with the same arguments: it is
    ///   worked out with these answers.
    /// - Err(Parked): worked out again, and it needs slots these answers don't cover: `asked`, then `grant`, again.
    pub fn grant(&mut self, run: &str, answers: &[(String, u32, Option<f64>)]) -> Result<bool> {
        let Some(Parked { mut ctx, flown, batch }) = self.parked.remove(run) else { return Err(Error::Conflict(format!("run {run} has no call waiting for limiter slots"))) };
        let asked = Self::asks_of(&ctx);
        let said = |ty: &str| answers.iter().find(|a| a.0 == ty).map_or((0, None), |a| (a.1, a.2));
        // As it was worked out: every slot it took was given, and every refusal it took was a refusal.
        let all = !ctx.inexact
            && asked.iter().all(|(ty, taken, probe)| {
                let (given, retry_at) = said(ty);
                if *probe {
                    given == *taken && retry_at.is_some()
                } else {
                    given >= *taken
                }
            });
        // What the answers say of each type, for the next transaction's guess.
        for (ty, taken, probe) in &asked {
            let (given, retry_at) = said(ty);
            let at = ctx.rt.guesses.iter().position(|g| g.ty == *ty);
            if given < *taken + *probe as u32 {
                // Refused. One that gave fewer than it had been given back isn't limited by what runs at once.
                let until = retry_at.unwrap_or(ctx.now);
                match at {
                    Some(at) => {
                        let g = &mut ctx.rt.guesses[at];
                        (g.by_release, g.credit, g.until) = (g.by_release && given >= *taken, 0, until);
                    }
                    None => ctx.rt.guesses.push(Guess { ty: ty.clone(), credit: 0, by_release: true, until }),
                }
            } else if let Some(at) = at {
                let g = &mut ctx.rt.guesses[at];
                if *probe || !g.by_release {
                    ctx.rt.guesses.remove(at); // it has more room than guessed: no guess
                } else {
                    g.credit = g.credit.saturating_sub(*taken);
                }
            }
        }
        if all {
            // The slots are this transaction's now, as if `acquire` had given them, and the refusals' times its own.
            for (ty, _, _) in asked.iter().filter(|a| a.2) {
                if let Some(retry_at) = said(ty).1 {
                    ctx.rt.limiter_at = Some(ctx.rt.limiter_at.map_or(retry_at, |at| at.min(retry_at)));
                }
            }
            ctx.probed.clear();
            ctx.acquired.append(&mut ctx.asked);
            match self.write(&mut ctx) {
                Ok(failure) => {
                    let rt = self.settle_ctx(ctx, true);
                    self.keep_runtime(run, rt);
                    if let Some(rt) = self.runtimes.get_mut(run) {
                        for (step, run_seq) in &flown {
                            if rt.inflight.get(step).is_some_and(|f| f.0 == *run_seq) {
                                rt.inflight.remove(step);
                            }
                        }
                        for (call, _) in batch.iter().flatten() {
                            if rt.inflight.get(&call.step).is_some_and(|f| f.1 == call.id) {
                                rt.inflight.remove(&call.step);
                            }
                        }
                    }
                    let drained = self.drain();
                    return failure.map_or(Ok(()), Err).and(drained).map(|_| true);
                }
                Err(Error::JournalConflict { .. }) => {
                    // Another writer got there first: the slots go back (`unmake`), and the call is made again.
                    let rt = self.settle_ctx(ctx, false);
                    self.keep_runtime(run, rt);
                    return self.again(run, batch);
                }
                Err(e) => {
                    let rt = self.settle_ctx(ctx, false);
                    self.keep_runtime(run, rt);
                    return Err(e);
                }
            }
        }
        // Not as worked out: keep the answers and the time, drop the transaction (the slots it was given are in the
        // answers, not in `acquired`: they stay held), and let the same call work it out again. Slots an earlier
        // answer gave, which this try had used, are the next try's too: they don't go back to the limiter.
        if let Some(limiter) = &self.d.limiter {
            let scope = ctx.st.scope.clone();
            let mut again = Vec::new();
            ctx.acquired.retain(|ty| !limiter.asks(&scope, ty) || (again.push(ty.clone()), false).1);
            for ty in again {
                match ctx.rt.grants.iter_mut().find(|g| g.0 == ty) {
                    Some(g) => g.1 += 1,
                    None => ctx.rt.grants.push((ty, 1, None)),
                }
            }
        }
        for (ty, _, _) in &asked {
            let (n, retry_at) = said(ty);
            match ctx.rt.grants.iter_mut().find(|g| g.0 == *ty) {
                Some(g) => (g.1, g.2) = (g.1 + n, retry_at),
                None => ctx.rt.grants.push((ty.clone(), n, retry_at)),
            }
        }
        ctx.rt.now = Some(ctx.now);
        let rt = self.settle_ctx(ctx, false);
        self.keep_runtime(run, rt);
        self.again(run, batch)
    }
    /// A parked transaction that wasn't written: the caller's to make again, unless it journals answers that came
    /// at once, which only the engine has.
    fn again(&mut self, run: &str, batch: Option<Vec<(Call, Value)>>) -> Result<bool> {
        let Some(batch) = batch else { return Ok(false) };
        let res = self.answers(run, &batch);
        if matches!(res, Err(Error::Parked)) {
            return res.map(|_| true);
        }
        let drained = self.drain();
        res.and(drained).map(|_| true)
    }

    pub fn list_runs(&self, q: &ListRunsQuery) -> Result<RunsPage> {
        crate::listing::check_list_query(q)?;
        self.d.store.list_runs(q)
    }

    pub fn get_run(&mut self, run: &str) -> Result<Option<RunView>> {
        let mut rt = self.take_runtime(run);
        let loaded = self.load(run, &mut rt, true);
        let view = loaded.and_then(|_| rt.st.as_mut().map(|st| self.view(run, st)).transpose());
        self.keep_runtime(run, rt);
        view
    }

    fn view(&mut self, run: &str, st: &mut RunState) -> Result<RunView> {
        let mut steps = Vec::new();
        let mut seen = FastSet::default();
        let unstarted = (0..st.steps.len()).filter(|i| st.steps[*i].as_ref().is_some_and(|s| s.first_seq.is_none()));
        for i in st.order.clone().into_iter().chain(unstarted.collect::<Vec<_>>()) {
            let step = st.step(i);
            let status = match step.phase {
                Phase::Done if step.skipped => "skipped",
                Phase::Done => "done",
                Phase::Failed => "failed",
                Phase::TimedOut => "timed_out",
                _ if st.ended.is_some() => "cancelled",
                Phase::Waiting | Phase::Asking => "waiting",
                _ => "running",
            };
            let mut v = StepView {
                step: step.id.to_string(),
                node: st.plan.nodes[step.plan].id.clone(),
                status: status.into(),
                attempts: step.attempt,
                started_at: step.first_at,
                ended_at: step.ended_at,
                first_seq: step.first_seq,
                last_seq: step.last_seq,
                waiting_on: step.wait.as_deref().cloned(),
                deadline: step.wait.as_ref().map(|_| step.deadline),
                error: step.error.clone().filter(|_| step.phase != Phase::Done),
                items: None,
            };
            // The For each itself, not its iterations: how many items, the ones not started too.
            if step.flow == Some(Flow::ForEach) && !step.iter && step.input.is_some() {
                if step.item_count.is_none() {
                    let count = match &step.items {
                        Some(items) => items.len() as i64,
                        None => self.record(run, step.input.clone().as_ref())?.get("items").and_then(Value::as_array).map_or(-1, |a| a.len() as i64),
                    };
                    st.step_mut(i).item_count = Some(count);
                }
                v.items = st.step(i).item_count.filter(|n| *n >= 0).map(|n| n as usize);
            }
            seen.insert(st.step(i).plan);
            steps.push(v);
        }
        let not_run = st.plan.nodes.iter().enumerate().filter(|(i, _)| !seen.contains(i));
        steps.extend(not_run.map(|(_, p)| StepView { step: p.id.clone(), node: p.id.clone(), status: "not_run".into(), ..Default::default() }));
        let input = if is_blob_ref(&st.input) { (*self.get_json(&blob_ref(&st.input))?).clone() } else { st.input.clone() };
        Ok(RunView {
            index: self.d.store.get_index(run)?.unwrap_or_else(|| st.index_row()),
            graph: (*st.graph).clone(),
            input,
            steps,
            outputs: st.ended.as_ref().and_then(|e| e.outputs.clone()),
            last_seq: st.seq,
        })
    }

    /// One page, in seq order: at most `limit` entries (default and most: EVENTS_PAGE_MAX).
    pub fn list_run_events(&self, run: &str, after_seq: u64, limit: Option<usize>) -> Result<Vec<Entry>> {
        self.d.store.read(run, after_seq, Some(limit.unwrap_or(EVENTS_PAGE_MAX).min(EVENTS_PAGE_MAX)))
    }

    /// An entry's input, outputs or value: blobs read back, secrets removed.
    pub fn get_payload(&mut self, run: &str, seq: u64) -> Result<Value> {
        let e = self.d.store.read(run, seq.saturating_sub(1), Some(1))?.pop().filter(|e| e.seq == seq).ok_or_else(|| Error::NotFound(format!("run {run} has no entry {seq}")))?;
        let v = match e.body {
            Body::RunStarted { input: v, .. } | Body::StateSet { value: v, .. } => Rc::new(v),
            Body::StepStarted { input: v, .. } | Body::StepDone { outputs: v, .. } => v,
            Body::SignalReceived { signal } => Rc::new(signal.payload.unwrap_or(Value::Null)),
            Body::RunEnded { outputs, .. } => Rc::new(outputs.map_or(Value::Null, Value::Object)),
            _ => Rc::new(Value::Null),
        };
        Ok(redact(if is_blob_ref(&v) { self.get_json(&blob_ref(&v))? } else { v }.as_ref()))
    }

    /// JSONL: line 1 is `{"format":1,"run":"…"}`, then one entry per line, keys in the contract's order.
    pub fn export_journal(&self, run: &str) -> Result<String> {
        let last = self.d.store.last_seq(run)?;
        if last == 0 {
            return Err(Error::NotFound(format!("no run {run}")));
        }
        let mut text = to_json(&json!({ "format": JOURNAL_FORMAT, "run": run })) + "\n";
        let mut seq = 0;
        while seq < last {
            let page = self.d.store.read(run, seq, Some(2000))?;
            let Some(end) = page.last() else { break };
            seq = end.seq;
            page.iter().for_each(|e| text += &(e.line() + "\n"));
        }
        Ok(text)
    }
}

// ---------- pure pieces ----------

/// The key and attempt of a step that is started directly (a Join, a pulled value): it has no state yet.
fn fresh_key(st: &RunState, id: &str) -> (String, u32) {
    (step_key(&st.run, id, st.reset_counts.get(id).copied().unwrap_or(0)), st.attempts.get(id).copied().unwrap_or(0) + 1)
}

/// The steps a close through `port` makes ready. Joins are left out: they start when their time comes (settle).
fn next_of(st: &RunState, step: usize, port: &str) -> Vec<String> {
    let s = st.step(step);
    let prefix = s.target_scope();
    let mut next: Vec<String> = Vec::new();
    for t in st.plan.nodes[s.plan].targets(port) {
        let node = &st.plan.nodes[t.node];
        let id = if prefix.is_empty() { node.id.clone() } else { join(prefix, ".", &node.id) };
        if node.flow != Some(Flow::Join) && !st.by_id.contains_key(id.as_str()) && !next.contains(&id) {
            next.push(id);
        }
    }
    next
}

fn matches(step: &Step, signal: &Signal) -> bool {
    let Some(m) = step.wait.as_ref().and_then(|w| w.matching.as_ref()) else { return false };
    if m.get("name").and_then(Value::as_str) != Some(&signal.name) || !contains(signal.payload.as_ref(), m.get("where")) {
        return false;
    }
    step.phase != Phase::Asking || matches!(signal.payload.as_ref().and_then(|p| p.as_object()).and_then(|p| p.get("decision")).and_then(Value::as_str), Some("retry" | "skip" | "fail"))
}

/// The `{{ port }}` at the start of `text`, if one is there: its name and its length.
pub(crate) fn placeholder(text: &str) -> Option<(&str, usize)> {
    let inner = text.strip_prefix("{{")?;
    let end = inner.find(['{', '}'])?;
    if end == 0 || !inner[end..].starts_with("}}") {
        return None;
    }
    let name = inner[..end].trim();
    let name = if name.is_empty() { &inner[end - inner[..end].chars().next_back()?.len_utf8()..end] } else { name };
    Some((name, end + 4))
}

/// Has this typed value a `{{` in a text of its own, or in one at any depth of an object or list? Keys don't count.
fn has_template(v: &Value) -> bool {
    match v {
        Value::String(s) => s.contains("{{"),
        Value::Array(a) => a.iter().any(has_template),
        Value::Object(o) => o.values().any(has_template),
        _ => false,
    }
}

/// A typed value with its templates filled: a text as `template` fills it, and every text at any depth of an object
/// or list the same way (`own` is still the port's name). Keys are never filled.
fn fill(v: &Value, input: &Obj, own: &str) -> Value {
    match v {
        Value::String(s) if s.contains("{{") => template(s, input, own),
        Value::Array(a) => Value::Array(a.iter().map(|x| fill(x, input, own)).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), fill(x, input, own))).collect()),
        _ => v.clone(),
    }
}

/// A typed text value with its `{{ port }}`s filled in. A text that is exactly one becomes the value itself.
fn template(text: &str, input: &Obj, own: &str) -> Value {
    if let Some((name, _)) = placeholder(text).filter(|p| p.1 == text.len()) {
        return if name == own { text.into() } else { read(input, name).cloned().unwrap_or(Value::Null) };
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("{{") {
        out += &rest[..at];
        rest = &rest[at..];
        match placeholder(rest) {
            Some((name, len)) => {
                match read(input, name).filter(|_| name != own) {
                    _ if name == own => out += &rest[..len],
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) => out += s,
                    Some(v) => out += &to_json(v),
                }
                rest = &rest[len..];
            }
            None => {
                out.push('{');
                rest = &rest[1..];
            }
        }
    }
    (out + rest).into()
}

/// A template's `{{ name }}`: the input of that name; else, for node.port.path, the path dug out of the ref input
/// node.port (the first dot after the node ends the port). Nothing when either isn't there.
fn read<'a>(input: &'a Obj, name: &str) -> Option<&'a Value> {
    if let Some(v) = input.get(name) {
        return Some(v);
    }
    // TS's /^([^.]+\.[^.]+)\.(.+)$/: its last dot-all stops at a line end.
    let mut dots = name.match_indices('.').map(|d| d.0);
    let (first, second) = (dots.next()?, dots.next()?);
    let path = &name[second + 1..];
    if first == 0 || second == first + 1 || path.is_empty() || path.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    dig_path(input.get(&name[..second]), path)
}

fn dig<'a>(value: Option<&'a Value>, path: Option<&Value>) -> Option<&'a Value> {
    match path.and_then(Value::as_str) {
        Some(path) if !path.is_empty() => dig_path(value, path),
        _ => value,
    }
}

fn dig_path<'a>(value: Option<&'a Value>, path: &str) -> Option<&'a Value> {
    path.split('.').try_fold(value?, |v, part| match v {
        Value::Array(a) => {
            let n = if part.trim().is_empty() { Some(0.0) } else { part.trim().parse::<f64>().ok() };
            n.filter(|n| n.fract() == 0.0 && *n >= 0.0).and_then(|n| a.get(n as usize))
        }
        Value::Object(o) => o.get(part),
        _ => None,
    })
}

fn truthy(v: Option<&Value>) -> bool {
    !matches!(v, None | Some(Value::Null) | Some(Value::Bool(false))) && v.and_then(Value::as_f64) != Some(0.0) && v.and_then(Value::as_str) != Some("")
}

/// A Router route's `when`: every test given must hold; none given always matches.
pub fn route_matches(value: Option<&Value>, when: Option<&Obj>) -> bool {
    let Some(when) = when else { return true };
    let found = dig(value, when.get("path"));
    let v = found.unwrap_or(&Value::Null);
    when.iter().all(|(op, arg)| match op.as_str() {
        "path" => true,
        "equals" => deep_equal(v, arg),
        "notEquals" => !deep_equal(v, arg),
        "in" => arg.as_array().is_some_and(|list| list.iter().any(|x| deep_equal(v, x))),
        "gt" | "gte" | "lt" | "lte" => {
            let c = match (v, arg) {
                (Value::Number(a), Value::Number(b)) => a.as_f64().partial_cmp(&b.as_f64()),
                (Value::String(a), Value::String(b)) => Some(js_cmp(a, b)),
                _ => None,
            };
            c.is_some_and(|c| match op.as_str() {
                "gt" => c.is_gt(),
                "gte" => c.is_ge(),
                "lt" => c.is_lt(),
                _ => c.is_le(),
            })
        }
        "contains" => match (v, arg) {
            (Value::String(text), _) => arg.as_str().is_some_and(|part| text.contains(part)),
            (Value::Array(list), _) => list.iter().any(|x| deep_equal(x, arg)),
            _ => false,
        },
        "exists" => !v.is_null() == (arg == &Value::Bool(true)),
        "truthy" => truthy(found) == (arg == &Value::Bool(true)),
        _ => false, // an unknown test never matches
    })
}
