//! Everything an engine needs, in memory: a store, a timer, a limiter, a clock you move by hand and run ids that
//! count up. For tests, the golden journals, and as the reference other stores are checked against.
use crate::contract::*;
use crate::util::{Error, Obj, Result};
use crate::json::Value;
use crate::listing::WaitingKey;
use sha2::{Digest, Sha256};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

/// 2026-01-01T00:00:00Z: where a fake clock starts unless told otherwise.
pub const T0: f64 = 1767225600000.0;

pub struct FakeClock(pub Cell<f64>);
impl FakeClock {
    /// Forward only.
    pub fn set(&self, t: f64) {
        self.0.set(self.0.get().max(t));
    }
}
impl Clock for FakeClock {
    fn now(&self) -> f64 {
        self.0.get()
    }
}

/// run_00000000000000000000000001, …02, …
pub struct CountingIds(pub Cell<u64>);
impl Ids for CountingIds {
    fn run(&self) -> String {
        self.0.set(self.0.get() + 1);
        format!("run_{:026}", self.0.get())
    }
}

/// Journals are kept as JSON text, one line per entry, as the TypeScript memory store keeps them.
#[derive(Default)]
pub struct MemoryStore {
    journals: RefCell<HashMap<String, Vec<String>>>,
    index: RefCell<HashMap<String, RunIndexRow>>,
    start_keys: RefCell<HashMap<(String, String), String>>,
    blobs: RefCell<HashMap<String, Vec<u8>>>,
    shared: RefCell<HashMap<(String, String), Obj>>,
}

impl Store for MemoryStore {
    fn append(&self, run: &str, entries: &[Entry], expect_seq: u64) -> Result<u64> {
        let mut journals = self.journals.borrow_mut();
        let at = journals.get(run).map_or(0, Vec::len) as u64;
        if at != expect_seq {
            return Err(Error::JournalConflict { run: run.into(), expected: expect_seq, actual: at });
        }
        if !entries.is_empty() {
            journals.entry(run.to_string()).or_default().extend(entries.iter().map(Entry::line));
        }
        Ok(at + entries.len() as u64)
    }
    fn read(&self, run: &str, after_seq: u64, limit: Option<usize>) -> Result<Vec<Entry>> {
        let journals = self.journals.borrow();
        let lines = journals.get(run).map_or(&[][..], Vec::as_slice);
        let page = lines.iter().skip(after_seq as usize).take(limit.unwrap_or(usize::MAX));
        page.map(|line| crate::json::from_str(line).map_err(|e| Error::Store(format!("journal of {run}: {e}")))).collect()
    }
    fn read_lines(&self, run: &str, after_seq: u64, limit: usize, each: &mut dyn FnMut(&str) -> Result<()>) -> Result<bool> {
        let journals = self.journals.borrow();
        let lines = journals.get(run).map_or(&[][..], Vec::as_slice);
        lines.iter().skip(after_seq as usize).take(limit).try_for_each(|line| each(line))?;
        Ok(true)
    }
    fn last_seq(&self, run: &str) -> Result<u64> {
        Ok(self.journals.borrow().get(run).map_or(0, Vec::len) as u64)
    }
    fn put_index(&self, row: &RunIndexRow) -> Result<()> {
        let mut index = self.index.borrow_mut();
        match index.get_mut(&row.run) {
            // The row is put after every append: write over the one kept, text for text, without a new row.
            Some(kept) => {
                let RunIndexRow { run: _, scope, workflow, graph_version, status, started_at, updated_at, ended_at, summary, deadline, waiting_on, steps } = row;
                (kept.started_at, kept.updated_at, kept.ended_at, kept.deadline, kept.steps) = (*started_at, *updated_at, *ended_at, *deadline, *steps);
                (kept.scope.clone_from(scope), kept.workflow.clone_from(workflow), kept.graph_version.clone_from(graph_version), kept.status.clone_from(status), kept.summary.clone_from(summary), kept.waiting_on.clone_from(waiting_on));
            }
            None => _ = index.insert(row.run.clone(), row.clone()),
        }
        Ok(())
    }
    fn get_index(&self, run: &str) -> Result<Option<RunIndexRow>> {
        Ok(self.index.borrow().get(run).cloned())
    }
    /// Newest first (failed ones first when asked); the cursor is how many rows were given.
    /// With order "waiting": waiting runs by `WaitingKey`; the cursor is the last row's key.
    fn list_runs(&self, q: &ListRunsQuery) -> Result<RunsPage> {
        let index = self.index.borrow();
        if q.order.as_deref() == Some("waiting") {
            let after = q.cursor.as_ref().filter(|c| !c.is_empty()).map(|c| WaitingKey::from_cursor(c)).transpose()?;
            let kinds = q.waiting_on.as_ref().filter(|k| !k.is_empty());
            let keep = |r: &&RunIndexRow| {
                r.status == "waiting"
                    && q.scope.as_ref().is_none_or(|s| *s == r.scope)
                    && q.workflow.as_ref().is_none_or(|w| *w == r.workflow)
                    && kinds.is_none_or(|k| r.waiting_on.as_ref().is_some_and(|on| k.contains(on)))
            };
            let mut keys: Vec<WaitingKey> = index.values().filter(keep).map(WaitingKey::of).filter(|k| after.as_ref().is_none_or(|a| k.cmp(a).is_gt())).collect();
            keys.sort_by(WaitingKey::cmp);
            let limit = q.limit.unwrap_or(50.0).clamp(1.0, 500.0) as usize;
            let more = keys.len() > limit;
            keys.truncate(limit);
            return Ok(RunsPage { cursor: keys.last().filter(|_| more).map(WaitingKey::cursor), runs: keys.iter().map(|k| index[&k.r].clone()).collect() });
        }
        let keep = |r: &&RunIndexRow| {
            q.scope.as_ref().is_none_or(|s| *s == r.scope)
                && q.workflow.as_ref().is_none_or(|w| *w == r.workflow)
                && q.status.as_ref().is_none_or(|s| s.is_empty() || s.contains(&r.status))
                && q.before.is_none_or(|b| r.started_at < b)
        };
        let mut rows: Vec<&RunIndexRow> = index.values().filter(keep).collect();
        let rank = |r: &RunIndexRow| !(q.failed_first && r.status == "failed");
        rows.sort_by(|a, b| rank(a).cmp(&rank(b)).then(b.started_at.total_cmp(&a.started_at)).then(b.run.cmp(&a.run)));
        let from = q.cursor.as_ref().and_then(|c| c.parse::<usize>().ok()).unwrap_or(0);
        let limit = q.limit.unwrap_or(50.0).clamp(1.0, 500.0) as usize;
        Ok(RunsPage { runs: rows.iter().skip(from).take(limit).map(|r| (*r).clone()).collect(), cursor: (from + limit < rows.len()).then(|| (from + limit).to_string()) })
    }
    fn claim_start_key(&self, scope: &str, start_key: &str, run: &str) -> Result<String> {
        Ok(self.start_keys.borrow_mut().entry((scope.into(), start_key.into())).or_insert(run.into()).clone())
    }
    fn put_blob(&self, data: &[u8]) -> Result<BlobRef> {
        let blob = format!("sha256:{}", Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect::<String>());
        self.blobs.borrow_mut().entry(blob.clone()).or_insert_with(|| data.to_vec());
        Ok(BlobRef { blob, bytes: data.len() as u64 })
    }
    fn get_blob(&self, r: &BlobRef) -> Result<Vec<u8>> {
        self.blobs.borrow().get(&r.blob).cloned().ok_or_else(|| Error::Store(format!("no blob {}", r.blob)))
    }
    fn get_shared_state(&self, scope: &str, workflow: &str) -> Result<Obj> {
        Ok(self.shared.borrow().get(&(scope.into(), workflow.into())).cloned().unwrap_or_default())
    }
    fn set_shared_state(&self, scope: &str, workflow: &str, field: &str, value: &Value) -> Result<()> {
        self.shared.borrow_mut().entry((scope.into(), workflow.into())).or_default().insert(field.into(), value.clone());
        Ok(())
    }
}

/// One wake per run; a test fires what is due with `next` and `take`.
#[derive(Default)]
pub struct MemoryTimer(RefCell<HashMap<String, f64>>);
impl MemoryTimer {
    /// The earliest wake set.
    pub fn next(&self) -> Option<(String, f64)> {
        self.0.borrow().iter().map(|(run, at)| (run.clone(), *at)).min_by(|a, b| a.1.total_cmp(&b.1).then(a.0.cmp(&b.0)))
    }
    /// Remove and return the runs whose wake is due, earliest first.
    pub fn take(&self, now: f64) -> Vec<String> {
        let mut due: Vec<(String, f64)> = self.0.borrow().iter().filter(|w| *w.1 <= now).map(|(run, at)| (run.clone(), *at)).collect();
        due.sort_by(|a, b| a.1.total_cmp(&b.1).then(a.0.cmp(&b.0)));
        due.iter().for_each(|d| _ = self.0.borrow_mut().remove(&d.0));
        due.into_iter().map(|d| d.0).collect()
    }
}
impl Timer for MemoryTimer {
    fn wake_at(&self, run: &str, at: f64) -> Result<()> {
        self.0.borrow_mut().insert(run.into(), at);
        Ok(())
    }
    fn clear(&self, run: &str) -> Result<()> {
        self.0.borrow_mut().remove(run);
        Ok(())
    }
}

/// Per scope and node type: at most `concurrent` at once and `perMinute` starts in any minute. "*": types not named.
pub struct MemoryLimiter {
    pub limits: Value,
    pub clock: Rc<FakeClock>,
    state: RefCell<HashMap<(String, String), (u64, Vec<f64>)>>,
}
impl MemoryLimiter {
    pub fn new(limits: Value, clock: Rc<FakeClock>) -> Self {
        MemoryLimiter { limits, clock, state: Default::default() }
    }
}
impl Limiter for MemoryLimiter {
    fn acquire(&self, scope: &str, node_type: &str) -> std::result::Result<(), f64> {
        let Some(limit) = self.limits.get(node_type).or(self.limits.get("*")) else { return Ok(()) };
        let mut state = self.state.borrow_mut();
        let (active, starts) = state.entry((scope.into(), node_type.into())).or_default();
        let now = self.clock.now();
        starts.retain(|at| *at > now - 60_000.0);
        if let Some(per_minute) = limit.get("perMinute").and_then(Value::as_f64).filter(|n| starts.len() as f64 >= *n) {
            let at = starts.len() as f64 - per_minute;
            return Err(starts.get(if at >= 0.0 && at.fract() == 0.0 { at as usize } else { usize::MAX }).copied().unwrap_or(now) + 60_000.0);
        }
        if limit.get("concurrent").and_then(Value::as_f64).is_some_and(|n| *active as f64 >= n) {
            return Err(now + 1000.0);
        }
        *active += 1;
        starts.push(now);
        Ok(())
    }
    fn release(&self, scope: &str, node_type: &str) {
        if let Some(s) = self.state.borrow_mut().get_mut(&(scope.into(), node_type.into())) {
            s.0 = s.0.saturating_sub(1);
        }
    }
}

// The engine takes its parts boxed; a test keeps a hand on each through an Rc.
impl<T: Store + ?Sized> Store for Rc<T> {
    fn append(&self, run: &str, entries: &[Entry], expect_seq: u64) -> Result<u64> {
        (**self).append(run, entries, expect_seq)
    }
    fn read(&self, run: &str, after_seq: u64, limit: Option<usize>) -> Result<Vec<Entry>> {
        (**self).read(run, after_seq, limit)
    }
    fn read_lines(&self, run: &str, after_seq: u64, limit: usize, each: &mut dyn FnMut(&str) -> Result<()>) -> Result<bool> {
        (**self).read_lines(run, after_seq, limit, each)
    }
    fn last_seq(&self, run: &str) -> Result<u64> {
        (**self).last_seq(run)
    }
    fn put_index(&self, row: &RunIndexRow) -> Result<()> {
        (**self).put_index(row)
    }
    fn get_index(&self, run: &str) -> Result<Option<RunIndexRow>> {
        (**self).get_index(run)
    }
    fn list_runs(&self, q: &ListRunsQuery) -> Result<RunsPage> {
        (**self).list_runs(q)
    }
    fn claim_start_key(&self, scope: &str, start_key: &str, run: &str) -> Result<String> {
        (**self).claim_start_key(scope, start_key, run)
    }
    fn put_blob(&self, data: &[u8]) -> Result<BlobRef> {
        (**self).put_blob(data)
    }
    fn get_blob(&self, r: &BlobRef) -> Result<Vec<u8>> {
        (**self).get_blob(r)
    }
    fn get_shared_state(&self, scope: &str, workflow: &str) -> Result<Obj> {
        (**self).get_shared_state(scope, workflow)
    }
    fn set_shared_state(&self, scope: &str, workflow: &str, field: &str, value: &Value) -> Result<()> {
        (**self).set_shared_state(scope, workflow, field, value)
    }
}
impl<T: Clock> Clock for Rc<T> {
    fn now(&self) -> f64 {
        (**self).now()
    }
}
impl<T: Timer> Timer for Rc<T> {
    fn wake_at(&self, run: &str, at: f64) -> Result<()> {
        (**self).wake_at(run, at)
    }
    fn clear(&self, run: &str) -> Result<()> {
        (**self).clear(run)
    }
}
impl<T: Limiter> Limiter for Rc<T> {
    fn acquire(&self, scope: &str, node_type: &str) -> std::result::Result<(), f64> {
        (**self).acquire(scope, node_type)
    }
    fn release(&self, scope: &str, node_type: &str) {
        (**self).release(scope, node_type)
    }
    fn asks(&self, scope: &str, node_type: &str) -> bool {
        (**self).asks(scope, node_type)
    }
}
impl<T: Ids> Ids for Rc<T> {
    fn run(&self) -> String {
        (**self).run()
    }
}
impl<T: Host> Host for Rc<T> {
    fn node_type(&self, name: &str) -> Option<NodeTypeInfo> {
        (**self).node_type(name)
    }
    fn run_step(&self, req: &StepRequest, run_seq: u64) -> Option<Value> {
        (**self).run_step(req, run_seq)
    }
    fn cancel_job(&self, run: &str, step: &str, job: &str, key: &str) {
        (**self).cancel_job(run, step, job, key)
    }
}

/// A fresh in-memory backend.
pub struct MemoryBackend {
    pub store: Rc<MemoryStore>,
    pub timer: Rc<MemoryTimer>,
    pub clock: Rc<FakeClock>,
    pub ids: Rc<CountingIds>,
    pub limiter: Option<Rc<MemoryLimiter>>,
}
impl MemoryBackend {
    pub fn new(limits: Option<Value>) -> Self {
        let clock = Rc::new(FakeClock(Cell::new(T0)));
        MemoryBackend { store: Default::default(), timer: Default::default(), ids: Rc::new(CountingIds(Cell::new(0))), limiter: limits.map(|l| Rc::new(MemoryLimiter::new(l, clock.clone()))), clock }
    }
    /// What an engine over this backend is handed, with `host`.
    pub fn deps(&self, host: impl Host + 'static) -> crate::engine::Deps {
        self.deps_on(host, None)
    }
    /// The same, with the journal in another store (a SQLite file) when one is given: the timer, clock, ids and
    /// limiter stay this backend's.
    pub fn deps_on(&self, host: impl Host + 'static, store: Option<Rc<dyn Store>>) -> crate::engine::Deps {
        crate::engine::Deps {
            store: store.map_or_else(|| Box::new(self.store.clone()) as Box<dyn Store>, |s| Box::new(s)),
            timer: Box::new(self.timer.clone()),
            clock: Box::new(self.clock.clone()),
            host: Box::new(host),
            ids: Box::new(self.ids.clone()),
            limiter: self.limiter.clone().map(|l| Box::new(l) as Box<dyn Limiter>),
        }
    }
}
