//! The engine's I/O for one run, over the module's imports: the store, the clock and the node types are asked at
//! once; what a Worker awaits (a step, the timer, a job cancel, a slot given back, shared state) is noted in `Out`
//! and handed back in the call's answer.
use buffaflow_core::*;
use buffaflow_core::json::{json, Value};
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

/// What the imports answer when the JS side threw: the call fails, and nothing of its transaction is kept.
const FAILED: u64 = u64::MAX;

#[cfg(target_arch = "wasm32")]
mod env {
    extern "C" {
        pub fn now() -> f64;
        pub fn random(ptr: *mut u8, len: usize);
        pub fn node_type(name: *const u8, name_len: usize) -> u64;
        pub fn append(run: *const u8, run_len: usize, lines: *const u8, lines_len: usize, expect_seq: f64) -> f64;
        pub fn read_lines(run: *const u8, run_len: usize, after_seq: f64, limit: f64) -> u64;
        pub fn last_seq(run: *const u8, run_len: usize) -> f64;
        pub fn put_index(row: *const u8, row_len: usize) -> i32;
        pub fn get_index(run: *const u8, run_len: usize) -> u64;
        pub fn put_blob(name: *const u8, name_len: usize, data: *const u8, data_len: usize) -> i32;
        pub fn get_blob(name: *const u8, name_len: usize) -> u64;
    }
}
/// Off wasm there is nothing to import from: the crate still builds (cargo test), and every import fails.
#[cfg(not(target_arch = "wasm32"))]
#[allow(clippy::missing_safety_doc)]
mod env {
    pub unsafe fn now() -> f64 {
        f64::NAN
    }
    pub unsafe fn random(_: *mut u8, _: usize) {}
    pub unsafe fn node_type(_: *const u8, _: usize) -> u64 {
        super::FAILED
    }
    pub unsafe fn append(_: *const u8, _: usize, _: *const u8, _: usize, _: f64) -> f64 {
        f64::NAN
    }
    pub unsafe fn read_lines(_: *const u8, _: usize, _: f64, _: f64) -> u64 {
        super::FAILED
    }
    pub unsafe fn last_seq(_: *const u8, _: usize) -> f64 {
        f64::NAN
    }
    pub unsafe fn put_index(_: *const u8, _: usize) -> i32 {
        1
    }
    pub unsafe fn get_index(_: *const u8, _: usize) -> u64 {
        super::FAILED
    }
    pub unsafe fn put_blob(_: *const u8, _: usize, _: *const u8, _: usize) -> i32 {
        1
    }
    pub unsafe fn get_blob(_: *const u8, _: usize) -> u64 {
        super::FAILED
    }
}

fn failed(what: &str) -> Error {
    Error::Store(format!("the Worker's {what} failed"))
}
/// The bytes an import answered with (it wrote them into room it got from `alloc`). None: it has none.
fn taken(packed: u64, what: &str) -> Result<Option<Vec<u8>>> {
    match packed {
        FAILED => Err(failed(what)),
        0 => Ok(None),
        _ => Ok(Some(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut((packed >> 32) as usize as *mut u8, (packed & 0xffff_ffff) as usize)) }.into_vec())),
    }
}
fn text(packed: u64, what: &str) -> Result<Option<String>> {
    taken(packed, what)?.map(|bytes| String::from_utf8(bytes).map_err(|_| failed(what))).transpose()
}
fn number(n: f64, what: &str) -> Result<f64> {
    if n.is_nan() {
        Err(failed(what))
    } else {
        Ok(n)
    }
}

pub fn random(bytes: &mut [u8]) {
    unsafe { env::random(bytes.as_mut_ptr(), bytes.len()) }
}
pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    bytes.iter().flat_map(|b| [DIGITS[(b >> 4) as usize] as char, DIGITS[(b & 15) as usize] as char]).collect()
}
/// A page of the journal as stored: lines joined by "\n". `limit` 0: to the end.
pub fn lines(run: &str, after_seq: u64, limit: usize) -> Result<String> {
    Ok(text(unsafe { env::read_lines(run.as_ptr(), run.len(), after_seq as f64, limit as f64) }, "read_lines")?.unwrap_or_default())
}
pub fn last_seq(run: &str) -> Result<u64> {
    number(unsafe { env::last_seq(run.as_ptr(), run.len()) }, "last_seq").map(|n| n as u64)
}

/// What one call leaves for its answer, and what the handle remembers between calls.
#[derive(Default)]
pub struct Out {
    /// The needs made in this call, as the answer lists them.
    pub needs: Vec<String>,
    /// Step needs not yet answered: the need's number, its step and run_seq.
    pub steps: Vec<(u64, String, u64)>,
    pub next_need: u64,
    /// Some(Some(at)): set the timer; Some(None): clear it.
    pub timer: Option<Option<f64>>,
    pub cancels: Vec<Value>,
    pub releases: Vec<Value>,
    pub shared_writes: Vec<Value>,
    pub appended: Option<(u64, u64)>,
    /// The run's shared state was read and isn't here yet: scope, workflow.
    pub want_shared: Option<(String, String)>,
    pub shared: Option<Obj>,
    pub scope: String,
    /// The last time the engine read, and the time it reads while a call is made again.
    pub last_now: f64,
    pub pinned: Option<f64>,
    types: HashMap<String, Option<NodeTypeInfo>>,
}

/// One run's side of every trait the engine is handed.
#[derive(Clone)]
pub struct Io {
    pub run: Rc<str>,
    pub out: Rc<RefCell<Out>>,
    /// The node types with a limit ("*": all). A slot of one of these is asked of the Worker.
    pub limited: Rc<[String]>,
}
impl Io {
    fn is_limited(&self, node_type: &str) -> bool {
        self.limited.iter().any(|t| t == "*" || t == node_type)
    }
    pub fn deps(&self) -> Deps {
        let part = || Box::new(self.clone());
        Deps { store: part(), timer: part(), clock: part(), host: part(), ids: part(), limiter: (!self.limited.is_empty()).then(|| part() as Box<dyn Limiter>) }
    }
}

impl Clock for Io {
    fn now(&self) -> f64 {
        let mut out = self.out.borrow_mut();
        out.last_now = out.pinned.unwrap_or_else(|| unsafe { env::now() });
        out.last_now
    }
}
impl Ids for Io {
    /// The run is the Worker's: it picked the object by it.
    fn run(&self) -> String {
        self.run.to_string()
    }
}
impl Timer for Io {
    fn wake_at(&self, _: &str, at: f64) -> Result<()> {
        self.out.borrow_mut().timer = Some(Some(at));
        Ok(())
    }
    fn clear(&self, _: &str) -> Result<()> {
        self.out.borrow_mut().timer = Some(None);
        Ok(())
    }
}
impl Limiter for Io {
    fn asks(&self, scope: &str, node_type: &str) -> bool {
        let limited = self.is_limited(node_type);
        if limited && self.out.borrow().scope != scope {
            self.out.borrow_mut().scope = scope.to_string();
        }
        limited
    }
    /// Only a type with no limit gets here: the engine never asks for a slot it `asks` for.
    fn acquire(&self, _: &str, _: &str) -> std::result::Result<(), f64> {
        Ok(())
    }
    fn release(&self, scope: &str, node_type: &str) {
        if self.is_limited(node_type) {
            self.out.borrow_mut().releases.push(json!({ "scope": scope, "type": node_type }));
        }
    }
}
impl Host for Io {
    fn node_type(&self, name: &str) -> Option<NodeTypeInfo> {
        if let Some(had) = self.out.borrow().types.get(name) {
            return had.clone();
        }
        let got = text(unsafe { env::node_type(name.as_ptr(), name.len()) }, "node_type").ok().flatten().and_then(|t| buffaflow_core::json::from_str(&t).ok());
        self.out.borrow_mut().types.insert(name.to_string(), got.clone());
        got
    }
    /// Every step is the Worker's to run: a need, answered by another call.
    fn run_step(&self, req: &StepRequest, run_seq: u64) -> Option<Value> {
        let mut out = self.out.borrow_mut();
        out.next_need += 1;
        let n = out.next_need;
        // Written straight out as text: a need is made for every step, and read by nobody here.
        let mut need = Vec::with_capacity(384);
        need.extend_from_slice(format!("{{\"id\":\"n{n}\",\"kind\":\"step\",\"request\":").as_bytes());
        match req.trace.as_ref().and_then(|t| crate::api::child_trace(Some(t), false)) {
            Some(span) => util::write_json(&StepRequest { trace: Some(span), ..req.clone() }, &mut need),
            None => util::write_json(req, &mut need),
        }
        need.extend_from_slice(format!(",\"runSeq\":{run_seq}}}").as_bytes());
        out.needs.push(String::from_utf8(need).unwrap_or_default());
        out.steps.push((n, req.step.clone(), run_seq));
        None
    }
    fn cancel_job(&self, run: &str, step: &str, job: &str, key: &str) {
        self.out.borrow_mut().cancels.push(json!({ "run": run, "step": step, "job": job, "key": key }));
    }
}
impl Store for Io {
    fn append(&self, run: &str, entries: &[Entry], expect_seq: u64) -> Result<u64> {
        let mut lines = String::with_capacity(entries.len() * 192);
        for (i, e) in entries.iter().enumerate() {
            if i > 0 {
                lines.push('\n');
            }
            lines.push_str(&e.line());
        }
        let last = number(unsafe { env::append(run.as_ptr(), run.len(), lines.as_ptr(), lines.len(), expect_seq as f64) }, "append")?;
        if last < 0.0 {
            return Err(Error::JournalConflict { run: run.to_string(), expected: expect_seq, actual: (-last - 1.0) as u64 });
        }
        let mut out = self.out.borrow_mut();
        out.appended = Some((out.appended.map_or(expect_seq + 1, |a| a.0), last as u64));
        Ok(last as u64)
    }
    fn read(&self, run: &str, after_seq: u64, limit: Option<usize>) -> Result<Vec<Entry>> {
        let page = lines(run, after_seq, limit.unwrap_or(0))?;
        page.lines().map(|line| buffaflow_core::json::from_str(line).map_err(|e| Error::Store(format!("journal of {run}: {e}")))).collect()
    }
    fn read_lines(&self, run: &str, after_seq: u64, limit: usize, each: &mut dyn FnMut(&str) -> Result<()>) -> Result<bool> {
        lines(run, after_seq, limit)?.lines().try_for_each(each).map(|_| true)
    }
    fn last_seq(&self, run: &str) -> Result<u64> {
        last_seq(run)
    }
    fn put_index(&self, row: &RunIndexRow) -> Result<()> {
        let row = to_json(row);
        match unsafe { env::put_index(row.as_ptr(), row.len()) } {
            0 => Ok(()),
            _ => Err(failed("put_index")),
        }
    }
    fn get_index(&self, run: &str) -> Result<Option<RunIndexRow>> {
        let Some(row) = text(unsafe { env::get_index(run.as_ptr(), run.len()) }, "get_index")? else { return Ok(None) };
        buffaflow_core::json::from_str(&row).map(Some).map_err(|e| Error::Store(format!("index row of {run}: {e}")))
    }
    /// The runs' list is the Worker's index object's, never one run's.
    fn list_runs(&self, _: &ListRunsQuery) -> Result<RunsPage> {
        Ok(RunsPage::default())
    }
    /// The Worker's entrypoint claimed the key before it picked this run's object.
    fn claim_start_key(&self, _: &str, _: &str, run: &str) -> Result<String> {
        Ok(run.to_string())
    }
    fn put_blob(&self, data: &[u8]) -> Result<BlobRef> {
        let name = format!("sha256:{}", hex(&Sha256::digest(data)));
        match unsafe { env::put_blob(name.as_ptr(), name.len(), data.as_ptr(), data.len()) } {
            0 => Ok(BlobRef { blob: name, bytes: data.len() as u64 }),
            _ => Err(failed("put_blob")),
        }
    }
    fn get_blob(&self, r: &BlobRef) -> Result<Vec<u8>> {
        taken(unsafe { env::get_blob(r.blob.as_ptr(), r.blob.len()) }, "get_blob")?.ok_or_else(|| Error::Store(format!("no blob {}", r.blob)))
    }
    /// Read under an await in the Worker: asked as a need, and the call is made again once it is here.
    fn get_shared_state(&self, scope: &str, workflow: &str) -> Result<Obj> {
        let mut out = self.out.borrow_mut();
        match &out.shared {
            Some(fields) => Ok(fields.clone()),
            None => {
                out.want_shared = Some((scope.to_string(), workflow.to_string()));
                Err(Error::Store("the run's shared state is asked of the Worker".into()))
            }
        }
    }
    fn set_shared_state(&self, scope: &str, workflow: &str, field: &str, value: &Value) -> Result<()> {
        self.out.borrow_mut().shared_writes.push(json!({ "scope": scope, "workflow": workflow, "field": field, "value": value }));
        Ok(())
    }
}
