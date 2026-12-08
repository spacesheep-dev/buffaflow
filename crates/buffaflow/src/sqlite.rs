//! The engine's store and timer on one SQLite file: the same tables as packages/store-sqlite, so a runs file made
//! by either CLI opens in the other. SQLite is the system's library, called through its C API (no crate).
use buffaflow_core::state::{permissive, replay};
use buffaflow_core::*;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::rc::Rc;

#[link(name = "sqlite3")]
extern "C" {
    fn sqlite3_open(path: *const c_char, db: *mut *mut c_void) -> c_int;
    fn sqlite3_close(db: *mut c_void) -> c_int;
    fn sqlite3_busy_timeout(db: *mut c_void, ms: c_int) -> c_int;
    fn sqlite3_errmsg(db: *mut c_void) -> *const c_char;
    fn sqlite3_changes(db: *mut c_void) -> c_int;
    fn sqlite3_exec(db: *mut c_void, sql: *const c_char, cb: *const c_void, arg: *mut c_void, err: *mut *mut c_char) -> c_int;
    fn sqlite3_prepare_v2(db: *mut c_void, sql: *const c_char, n: c_int, stmt: *mut *mut c_void, tail: *mut *const c_char) -> c_int;
    fn sqlite3_finalize(stmt: *mut c_void) -> c_int;
    fn sqlite3_reset(stmt: *mut c_void) -> c_int;
    fn sqlite3_clear_bindings(stmt: *mut c_void) -> c_int;
    fn sqlite3_step(stmt: *mut c_void) -> c_int;
    fn sqlite3_bind_text(stmt: *mut c_void, i: c_int, text: *const c_char, n: c_int, free: isize) -> c_int;
    fn sqlite3_bind_blob(stmt: *mut c_void, i: c_int, data: *const c_void, n: c_int, free: isize) -> c_int;
    fn sqlite3_bind_int64(stmt: *mut c_void, i: c_int, v: i64) -> c_int;
    fn sqlite3_bind_double(stmt: *mut c_void, i: c_int, v: f64) -> c_int;
    fn sqlite3_bind_null(stmt: *mut c_void, i: c_int) -> c_int;
    fn sqlite3_column_type(stmt: *mut c_void, i: c_int) -> c_int;
    fn sqlite3_column_text(stmt: *mut c_void, i: c_int) -> *const u8;
    fn sqlite3_column_blob(stmt: *mut c_void, i: c_int) -> *const u8;
    fn sqlite3_column_bytes(stmt: *mut c_void, i: c_int) -> c_int;
    fn sqlite3_column_int64(stmt: *mut c_void, i: c_int) -> i64;
    fn sqlite3_column_double(stmt: *mut c_void, i: c_int) -> f64;
}
const ROW: c_int = 100;
const DONE: c_int = 101;
const NULL: c_int = 5;

/// A value bound to a `?`.
#[derive(Clone, Copy)]
pub enum P<'a> {
    T(&'a str),
    B(&'a [u8]),
    I(i64),
    F(f64),
    N,
}
/// A time or a count: whole numbers are stored as integers, as node:sqlite stores a JS number.
fn num(x: f64) -> P<'static> {
    if x.fract() == 0.0 && x.abs() < 9e15 {
        P::I(x as i64)
    } else {
        P::F(x)
    }
}

/// One row of a result, read by column.
pub struct Row(*mut c_void);
impl Row {
    pub fn text(&self, i: c_int) -> &str {
        // SAFETY: the statement is on a row; SQLite gives UTF-8 text of column_bytes bytes, valid until the next step.
        unsafe {
            let p = sqlite3_column_text(self.0, i);
            if p.is_null() {
                return "";
            }
            std::str::from_utf8(std::slice::from_raw_parts(p, sqlite3_column_bytes(self.0, i) as usize)).unwrap_or("")
        }
    }
    pub fn blob(&self, i: c_int) -> Vec<u8> {
        // SAFETY: as text().
        unsafe {
            let p = sqlite3_column_blob(self.0, i);
            if p.is_null() {
                return Vec::new();
            }
            std::slice::from_raw_parts(p, sqlite3_column_bytes(self.0, i) as usize).to_vec()
        }
    }
    pub fn int(&self, i: c_int) -> i64 {
        unsafe { sqlite3_column_int64(self.0, i) }
    }
    pub fn float(&self, i: c_int) -> f64 {
        unsafe { sqlite3_column_double(self.0, i) }
    }
    pub fn is_null(&self, i: c_int) -> bool {
        unsafe { sqlite3_column_type(self.0, i) == NULL }
    }
}

/// One connection, with its statements kept prepared by their SQL.
pub struct Db {
    raw: *mut c_void,
    stmts: RefCell<HashMap<String, *mut c_void>>,
}
impl Drop for Db {
    fn drop(&mut self) {
        // SAFETY: every statement was prepared on this connection and is finalized once, before it closes.
        unsafe {
            for stmt in self.stmts.borrow().values() {
                sqlite3_finalize(*stmt);
            }
            sqlite3_close(self.raw);
        }
    }
}
impl Db {
    pub fn open(path: &str) -> Result<Db> {
        let c = CString::new(path).map_err(|_| Error::Store(format!("bad path {path}")))?;
        let mut raw = std::ptr::null_mut();
        // SAFETY: `c` is a C string and `raw` a place for the handle; a handle is returned even on failure.
        let rc = unsafe { sqlite3_open(c.as_ptr(), &mut raw) };
        let db = Db { raw, stmts: Default::default() };
        if rc != 0 {
            return Err(db.error(&format!("can't open {path}")));
        }
        unsafe { sqlite3_busy_timeout(db.raw, 10_000) };
        Ok(db)
    }
    fn error(&self, what: &str) -> Error {
        // SAFETY: errmsg is a C string owned by the connection.
        let msg = unsafe { CStr::from_ptr(sqlite3_errmsg(self.raw)) }.to_string_lossy().into_owned();
        Error::Store(format!("sqlite: {what}: {msg}"))
    }
    pub fn exec(&self, sql: &str) -> Result<()> {
        let c = CString::new(sql).map_err(|_| Error::Store("sql with a NUL".into()))?;
        // SAFETY: a C string, no callback.
        match unsafe { sqlite3_exec(self.raw, c.as_ptr(), std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut()) } {
            0 => Ok(()),
            _ => Err(self.error(sql.split_whitespace().take(3).collect::<Vec<_>>().join(" ").as_str())),
        }
    }
    /// Run one statement; `each` is called per row. Returns how many rows it changed.
    pub fn run(&self, sql: &str, params: &[P], each: &mut dyn FnMut(&Row) -> Result<()>) -> Result<i64> {
        let known = self.stmts.borrow().get(sql).copied();
        let stmt = match known {
            Some(stmt) => stmt,
            None => {
                let mut stmt = std::ptr::null_mut();
                // SAFETY: sql is valid for its length; the statement is kept until the connection drops.
                if unsafe { sqlite3_prepare_v2(self.raw, sql.as_ptr() as *const c_char, sql.len() as c_int, &mut stmt, std::ptr::null_mut()) } != 0 {
                    return Err(self.error(sql));
                }
                self.stmts.borrow_mut().insert(sql.to_string(), stmt);
                stmt
            }
        };
        // SAFETY: bound values outlive the steps below (free = 0, static for the call), and the statement is reset
        // and its bindings cleared before this returns.
        unsafe {
            for (i, p) in params.iter().enumerate() {
                let i = i as c_int + 1;
                match *p {
                    P::T(t) => sqlite3_bind_text(stmt, i, t.as_ptr() as *const c_char, t.len() as c_int, 0),
                    P::B(b) => sqlite3_bind_blob(stmt, i, if b.is_empty() { b"\0".as_ptr() } else { b.as_ptr() } as *const c_void, b.len() as c_int, 0),
                    P::I(n) => sqlite3_bind_int64(stmt, i, n),
                    P::F(x) => sqlite3_bind_double(stmt, i, x),
                    P::N => sqlite3_bind_null(stmt, i),
                };
            }
            let mut out = Ok(());
            let rc = loop {
                match sqlite3_step(stmt) {
                    ROW => {
                        out = each(&Row(stmt));
                        if out.is_err() {
                            break DONE;
                        }
                    }
                    rc => break rc,
                }
            };
            let failed = (rc != DONE).then(|| self.error(sql));
            sqlite3_reset(stmt);
            sqlite3_clear_bindings(stmt);
            out?;
            failed.map_or(Ok(sqlite3_changes(self.raw) as i64), Err)
        }
    }
    pub fn change(&self, sql: &str, params: &[P]) -> Result<i64> {
        self.run(sql, params, &mut |_| Ok(()))
    }
    /// The first row, through `read`.
    pub fn one<T>(&self, sql: &str, params: &[P], read: impl Fn(&Row) -> T) -> Result<Option<T>> {
        let mut got = None;
        self.run(sql, params, &mut |row| {
            got.get_or_insert_with(|| read(row));
            Ok(())
        })?;
        Ok(got)
    }
    /// `work` in a write transaction (BEGIN IMMEDIATE: the write lock is taken up front).
    pub fn tx<T>(&self, work: impl FnOnce() -> Result<T>) -> Result<T> {
        self.exec("BEGIN IMMEDIATE")?;
        match work() {
            Ok(v) => self.exec("COMMIT").map(|_| v),
            Err(e) => {
                let _ = self.exec("ROLLBACK");
                Err(e)
            }
        }
    }
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS journal (
  run TEXT NOT NULL, seq INTEGER NOT NULL, entry TEXT NOT NULL,
  PRIMARY KEY (run, seq)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS runs (
  run TEXT PRIMARY KEY, scope TEXT NOT NULL, workflow TEXT NOT NULL, graph_version TEXT NOT NULL,
  status TEXT NOT NULL, failed INTEGER NOT NULL, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  ended_at INTEGER, summary TEXT, steps INTEGER NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0, stale INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS unindexed (run TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS runs_by_start ON runs (started_at DESC, run DESC);
CREATE INDEX IF NOT EXISTS runs_by_failed ON runs (failed DESC, started_at DESC, run DESC);
CREATE INDEX IF NOT EXISTS runs_by_scope ON runs (scope, started_at DESC, run DESC);
CREATE INDEX IF NOT EXISTS runs_by_scope_failed ON runs (scope, failed DESC, started_at DESC, run DESC);
CREATE INDEX IF NOT EXISTS runs_by_workflow ON runs (scope, workflow, started_at DESC, run DESC);
CREATE TABLE IF NOT EXISTS start_keys (
  scope TEXT NOT NULL, key TEXT NOT NULL, run TEXT NOT NULL, PRIMARY KEY (scope, key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS shared_state (
  scope TEXT NOT NULL, workflow TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY (scope, workflow, field)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS wakes (run TEXT PRIMARY KEY, at INTEGER NOT NULL, claim TEXT);
CREATE INDEX IF NOT EXISTS wakes_by_at ON wakes (at);
CREATE INDEX IF NOT EXISTS runs_stale ON runs (run) WHERE stale = 1;
";

/// Open (or make) a runs file. ":memory:" works for tests.
pub fn open(path: &str) -> Result<Rc<Db>> {
    let db = Db::open(path)?;
    if path != ":memory:" {
        db.exec("PRAGMA journal_mode = WAL")?;
    }
    db.exec("PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -32000")?;
    db.tx(|| db.exec(SCHEMA))?;
    let db = Rc::new(db);
    // Index rows an append left behind (a crash between an append and its index write) are rebuilt from the journal.
    let _ = SqliteStore(db.clone()).reconcile();
    Ok(db)
}

const INDEX_COLUMNS: &str = "run, scope, workflow, graph_version, status, started_at, updated_at, ended_at, summary, steps";
fn index_row(r: &Row) -> RunIndexRow {
    RunIndexRow {
        run: r.text(0).into(),
        scope: r.text(1).into(),
        workflow: r.text(2).into(),
        graph_version: r.text(3).into(),
        status: r.text(4).into(),
        started_at: r.float(5),
        updated_at: r.float(6),
        ended_at: (!r.is_null(7)).then(|| r.float(7)),
        summary: (!r.is_null(8)).then(|| r.text(8).to_string()),
        steps: r.int(9) as u64,
    }
}

pub struct SqliteStore(pub Rc<Db>);
impl SqliteStore {
    /// Inside a transaction: write a row that stands for the journal up to `seq`; it never replaces one that stands
    /// for more.
    fn write_index(&self, r: &RunIndexRow, seq: u64) -> Result<()> {
        let (ended, summary) = (r.ended_at.map_or(P::N, num), r.summary.as_deref().map_or(P::N, P::T));
        self.0.change(
            "INSERT INTO runs (run, scope, workflow, graph_version, status, failed, started_at, updated_at, ended_at, summary, steps, seq, stale)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
             ON CONFLICT (run) DO UPDATE SET scope = excluded.scope, workflow = excluded.workflow,
               graph_version = excluded.graph_version, status = excluded.status, failed = excluded.failed,
               started_at = excluded.started_at, updated_at = excluded.updated_at, ended_at = excluded.ended_at,
               summary = excluded.summary, steps = excluded.steps, seq = excluded.seq
             WHERE runs.seq <= excluded.seq",
            &[P::T(&r.run), P::T(&r.scope), P::T(&r.workflow), P::T(&r.graph_version), P::T(&r.status), P::I((r.status == "failed") as i64), num(r.started_at), num(r.updated_at), ended, summary, P::I(r.steps as i64), P::I(seq as i64)],
        )?;
        self.0.change("DELETE FROM unindexed WHERE run = ?", &[P::T(&r.run)])?;
        self.0.change("UPDATE runs SET stale = 0 WHERE run = ? AND stale = 1 AND seq >= (SELECT coalesce(max(seq), 0) FROM journal WHERE run = ?)", &[P::T(&r.run), P::T(&r.run)])?;
        Ok(())
    }

    /// Rebuild, from its journal, every index row an append left behind. Returns how many rows it wrote.
    pub fn reconcile(&self) -> Result<usize> {
        let mut behind = Vec::new();
        self.0.run("SELECT run FROM unindexed UNION SELECT run FROM runs WHERE stale = 1", &[], &mut |r| Ok(behind.push(r.text(0).to_string())))?;
        let mut mended = 0;
        for run in behind {
            let Ok(entries) = self.read(&run, 0, None) else { continue };
            let Ok(Some(st)) = replay(entries.iter(), &permissive) else { continue };
            let seq = entries.last().map_or(0, |e| e.seq);
            mended += self.0.tx(|| {
                if self.last_seq(&run)? != seq {
                    return Ok(0); // another process is writing it: its own index write is on its way
                }
                self.write_index(&st.index_row(), seq).map(|_| 1)
            })?;
        }
        Ok(mended)
    }
}

fn bad(what: &str, e: impl std::fmt::Display) -> Error {
    Error::Store(format!("{what}: {e}"))
}

impl Store for SqliteStore {
    fn append(&self, run: &str, entries: &[Entry], expect_seq: u64) -> Result<u64> {
        // Serialized before the transaction, so nothing is half written.
        let lines: Vec<(i64, String)> = entries.iter().map(|e| (e.seq as i64, e.line())).collect();
        self.0.tx(|| {
            let actual = self.last_seq(run)?;
            if actual != expect_seq {
                return Err(Error::JournalConflict { run: run.into(), expected: expect_seq, actual });
            }
            for (seq, line) in &lines {
                self.0.change("INSERT INTO journal (run, seq, entry) VALUES (?, ?, ?)", &[P::T(run), P::I(*seq), P::T(line)])?;
            }
            // In the same transaction: the index row is now behind the journal. Its next write, or the next open, mends it.
            if !lines.is_empty() {
                if expect_seq == 0 {
                    self.0.change("INSERT INTO unindexed (run) VALUES (?) ON CONFLICT DO NOTHING", &[P::T(run)])?;
                }
                self.0.change("UPDATE runs SET stale = 1 WHERE run = ? AND stale = 0", &[P::T(run)])?;
            }
            Ok(expect_seq + lines.len() as u64)
        })
    }
    fn read(&self, run: &str, after_seq: u64, limit: Option<usize>) -> Result<Vec<Entry>> {
        let mut out = Vec::new();
        self.read_lines(run, after_seq, limit.unwrap_or(usize::MAX), &mut |line| {
            out.push(serde_json::from_str(line).map_err(|e| bad(&format!("journal of {run}"), e))?);
            Ok(())
        })?;
        Ok(out)
    }
    fn read_lines(&self, run: &str, after_seq: u64, limit: usize, each: &mut dyn FnMut(&str) -> Result<()>) -> Result<bool> {
        let limit = i64::try_from(limit).unwrap_or(-1);
        self.0.run("SELECT entry FROM journal WHERE run = ? AND seq > ? ORDER BY seq LIMIT ?", &[P::T(run), P::I(after_seq as i64), P::I(limit)], &mut |row| each(row.text(0)))?;
        Ok(true)
    }
    fn last_seq(&self, run: &str) -> Result<u64> {
        Ok(self.0.one("SELECT coalesce(max(seq), 0) FROM journal WHERE run = ?", &[P::T(run)], |r| r.int(0))?.unwrap_or(0) as u64)
    }
    fn put_index(&self, row: &RunIndexRow) -> Result<()> {
        self.0.tx(|| self.write_index(row, self.last_seq(&row.run)?))
    }
    fn get_index(&self, run: &str) -> Result<Option<RunIndexRow>> {
        self.0.one(&format!("SELECT {INDEX_COLUMNS} FROM runs WHERE run = ?"), &[P::T(run)], index_row)
    }
    /// Newest first (failed first when asked), by keyset: the cursor is the last row's place, as the TS store's.
    fn list_runs(&self, q: &ListRunsQuery) -> Result<RunsPage> {
        let mut wher: Vec<String> = Vec::new();
        let mut params: Vec<P> = Vec::new();
        if let Some(scope) = &q.scope {
            wher.push("scope = ?".into());
            params.push(P::T(scope));
        }
        if let Some(workflow) = &q.workflow {
            wher.push("workflow = ?".into());
            params.push(P::T(workflow));
        }
        if let Some(status) = q.status.as_ref().filter(|s| !s.is_empty()) {
            wher.push(format!("status IN ({})", vec!["?"; status.len()].join(", ")));
            params.extend(status.iter().map(|s| P::T(s)));
        }
        if let Some(before) = q.before {
            wher.push("started_at < ?".into());
            params.push(num(before));
        }
        let cursor = q.cursor.as_ref().filter(|c| !c.is_empty()).map(|c| {
            let c: Value = crate::util::base64url_decode(c).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
            match (c["t"].as_f64(), c["r"].as_str()) {
                (Some(t), Some(r)) => Ok((c["f"].as_i64().unwrap_or(0), t, r.to_string())),
                _ => Err(Error::Invalid("cursor: isn't one this engine gave".into())),
            }
        });
        let cursor = cursor.transpose()?;
        if let Some((f, t, r)) = &cursor {
            if q.failed_first {
                wher.push("(failed, started_at, run) < (?, ?, ?)".into());
                params.push(P::I(*f));
            } else {
                wher.push("(started_at, run) < (?, ?)".into());
            }
            params.extend([num(*t), P::T(r)]);
        }
        let limit = (q.limit.unwrap_or(50.0).trunc() as i64).clamp(1, 500);
        params.push(P::I(limit + 1));
        let sql = format!(
            "SELECT {INDEX_COLUMNS} FROM runs{}{} ORDER BY {}started_at DESC, run DESC LIMIT ?",
            if wher.is_empty() { "" } else { " WHERE " },
            wher.join(" AND "),
            if q.failed_first { "failed DESC, " } else { "" }
        );
        let mut runs = Vec::new();
        self.0.run(&sql, &params, &mut |r| Ok(runs.push(index_row(r))))?;
        let mut page = RunsPage { runs, cursor: None };
        if page.runs.len() as i64 > limit {
            page.runs.truncate(limit as usize);
            let last = page.runs.last().expect("limit is at least 1");
            let mut c = serde_json::json!({ "t": last.started_at, "r": last.run });
            if q.failed_first {
                c["f"] = ((last.status == "failed") as i64).into();
            }
            page.cursor = Some(crate::util::base64url(to_json(&c).as_bytes()));
        }
        Ok(page)
    }
    fn claim_start_key(&self, scope: &str, start_key: &str, run: &str) -> Result<String> {
        self.0.change("INSERT INTO start_keys (scope, key, run) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", &[P::T(scope), P::T(start_key), P::T(run)])?;
        Ok(self.0.one("SELECT run FROM start_keys WHERE scope = ? AND key = ?", &[P::T(scope), P::T(start_key)], |r| r.text(0).to_string())?.unwrap_or_else(|| run.into()))
    }
    fn put_blob(&self, data: &[u8]) -> Result<BlobRef> {
        let blob = format!("sha256:{}", Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect::<String>());
        self.0.change("INSERT INTO blobs (id, bytes, data) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", &[P::T(&blob), P::I(data.len() as i64), P::B(data)])?;
        Ok(BlobRef { blob, bytes: data.len() as u64 })
    }
    fn get_blob(&self, r: &BlobRef) -> Result<Vec<u8>> {
        self.0.one("SELECT data FROM blobs WHERE id = ?", &[P::T(&r.blob)], |row| row.blob(0))?.ok_or_else(|| Error::Store(format!("no blob {}", r.blob)))
    }
    fn get_shared_state(&self, scope: &str, workflow: &str) -> Result<Obj> {
        let mut out = Obj::new();
        self.0.run("SELECT field, value FROM shared_state WHERE scope = ? AND workflow = ?", &[P::T(scope), P::T(workflow)], &mut |r| {
            out.insert(r.text(0).into(), serde_json::from_str(r.text(1)).map_err(|e| bad("shared state", e))?);
            Ok(())
        })?;
        Ok(out)
    }
    fn set_shared_state(&self, scope: &str, workflow: &str, field: &str, value: &Value) -> Result<()> {
        self.0.change(
            "INSERT INTO shared_state (scope, workflow, field, value) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value",
            &[P::T(scope), P::T(workflow), P::T(field), P::T(&to_json(value))],
        )?;
        Ok(())
    }
}

/// One wake per run, in the runs file's `wakes` table (so a later process finds it) and in this process.
pub struct SqliteTimer {
    db: Rc<Db>,
    here: RefCell<HashMap<String, f64>>,
}
impl SqliteTimer {
    pub fn new(db: Rc<Db>) -> Self {
        SqliteTimer { db, here: Default::default() }
    }
    /// When this run next wakes, if this process set its wake.
    pub fn next_at(&self, run: &str) -> Option<f64> {
        self.here.borrow().get(run).copied()
    }
    /// Every wake in the file that is due, earliest first, and when the next one after them is.
    pub fn due(&self, now: f64) -> Result<(Vec<(String, f64)>, Option<f64>)> {
        let mut due = Vec::new();
        self.db.run("SELECT run, at FROM wakes WHERE at <= ? ORDER BY at LIMIT 256", &[num(now.floor())], &mut |r| Ok(due.push((r.text(0).to_string(), r.float(1)))))?;
        let next = self.db.one("SELECT min(at) FROM wakes WHERE at > ?", &[num(now.floor())], |r| (!r.is_null(0)).then(|| r.float(0)))?.flatten();
        Ok((due, next))
    }
    /// A wake that was delivered and that the engine neither set again nor cleared: taken off, so it isn't delivered again.
    pub fn delivered(&self, run: &str, at: f64) -> Result<()> {
        if self.db.change("DELETE FROM wakes WHERE run = ? AND at = ?", &[P::T(run), num(at)])? > 0 {
            self.here.borrow_mut().remove(run);
        }
        Ok(())
    }
}
impl Timer for SqliteTimer {
    fn wake_at(&self, run: &str, at: f64) -> Result<()> {
        self.here.borrow_mut().insert(run.into(), at);
        self.db.change("INSERT INTO wakes (run, at, claim) VALUES (?, ?, NULL) ON CONFLICT (run) DO UPDATE SET at = excluded.at, claim = NULL", &[P::T(run), num(at.ceil())])?;
        Ok(())
    }
    fn clear(&self, run: &str) -> Result<()> {
        self.here.borrow_mut().remove(run);
        self.db.change("DELETE FROM wakes WHERE run = ?", &[P::T(run)])?;
        Ok(())
    }
}
