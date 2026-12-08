//! The engine's store and timer on one SQLite file: the same tables as packages/store-sqlite, so a runs file made
//! by either CLI opens in the other. SQLite is compiled in (rusqlite, bundled): the binary needs no library where it runs.
use buffaflow_core::state::{permissive, replay};
use buffaflow_core::*;
use buffaflow_core::json::Value;
use buffaflow_core::listing::{wait_rank, WaitingKey, WAITING_SQL_KEY, WAIT_ORDER};
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;

/// A value bound to a `?`.
#[derive(Clone, Copy)]
pub enum P<'a> {
    T(&'a str),
    B(&'a [u8]),
    I(i64),
    F(f64),
    N,
}
impl rusqlite::ToSql for P<'_> {
    fn to_sql(&self) -> rusqlite::Result<rusqlite::types::ToSqlOutput<'_>> {
        use rusqlite::types::{ToSqlOutput, Value as V, ValueRef};
        Ok(match *self {
            P::T(t) => ToSqlOutput::Borrowed(ValueRef::Text(t.as_bytes())),
            P::B(b) => ToSqlOutput::Borrowed(ValueRef::Blob(b)),
            P::I(n) => ToSqlOutput::Owned(V::Integer(n)),
            P::F(x) => ToSqlOutput::Owned(V::Real(x)),
            P::N => ToSqlOutput::Owned(V::Null),
        })
    }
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
pub struct Row<'a>(&'a rusqlite::Row<'a>);
impl Row<'_> {
    fn at(&self, i: usize) -> rusqlite::types::ValueRef<'_> {
        self.0.get_ref(i).unwrap_or(rusqlite::types::ValueRef::Null)
    }
    pub fn text(&self, i: usize) -> &str {
        self.at(i).as_str().unwrap_or("")
    }
    pub fn blob(&self, i: usize) -> Vec<u8> {
        self.at(i).as_bytes().map(<[u8]>::to_vec).unwrap_or_default()
    }
    pub fn int(&self, i: usize) -> i64 {
        use rusqlite::types::ValueRef;
        match self.at(i) {
            ValueRef::Integer(n) => n,
            ValueRef::Real(x) => x as i64,
            _ => 0,
        }
    }
    pub fn float(&self, i: usize) -> f64 {
        use rusqlite::types::ValueRef;
        match self.at(i) {
            ValueRef::Integer(n) => n as f64,
            ValueRef::Real(x) => x,
            _ => 0.0,
        }
    }
    pub fn is_null(&self, i: usize) -> bool {
        matches!(self.at(i), rusqlite::types::ValueRef::Null)
    }
}

/// Group commit, as the TS store's: one commit per append instead of two. A `put_index` that changes only `steps`
/// and `updated_at` is kept here and written inside the next append's transaction, or by `flush_index` (a list, the
/// app going idle, the connection closing), whichever is first; this connection reads it back at once. Any other
/// change (a status, an end, a summary, a run's first row) is written before `put_index` returns. So after a crash
/// a run's index row may be one append behind its journal, never ahead; the append marked it, and the next open
/// rebuilds it.
#[derive(Default)]
struct Group {
    /// Index rows not yet written, and the journal seq each stands for.
    pending: BTreeMap<String, (RunIndexRow, u64)>,
    /// The last row this connection was given per run: tells a steps-only change from one that must be written now.
    last: HashMap<String, RunIndexRow>,
    /// The journal's last seq per run as this connection last saw it: the seq an index row stands for.
    known: HashMap<String, u64>,
}

/// One connection, with its statements kept prepared by their SQL.
pub struct Db {
    // Before `conn`: dropping a Db writes the index rows still in memory, then closes.
    group: RefCell<Group>,
    conn: rusqlite::Connection,
}
impl Drop for Db {
    fn drop(&mut self) {
        let _ = self.flush_index();
    }
}
fn failed(what: &str, e: rusqlite::Error) -> Error {
    Error::Store(format!("sqlite: {what}: {e}"))
}
impl Db {
    pub fn open(path: &str) -> Result<Db> {
        let conn = rusqlite::Connection::open(path).map_err(|e| failed(&format!("can't open {path}"), e))?;
        conn.busy_timeout(std::time::Duration::from_secs(10)).map_err(|e| failed("busy_timeout", e))?;
        conn.set_prepared_statement_cache_capacity(128);
        Ok(Db { group: Default::default(), conn })
    }
    pub fn exec(&self, sql: &str) -> Result<()> {
        self.conn.execute_batch(sql).map_err(|e| failed(sql.split_whitespace().take(3).collect::<Vec<_>>().join(" ").as_str(), e))
    }
    /// Run one statement; `each` is called per row. Returns how many rows it changed.
    pub fn run(&self, sql: &str, params: &[P], each: &mut dyn FnMut(&Row) -> Result<()>) -> Result<i64> {
        let mut stmt = self.conn.prepare_cached(sql).map_err(|e| failed(sql, e))?;
        for (i, p) in params.iter().enumerate() {
            stmt.raw_bind_parameter(i + 1, p).map_err(|e| failed(sql, e))?;
        }
        let mut rows = stmt.raw_query();
        while let Some(row) = rows.next().map_err(|e| failed(sql, e))? {
            each(&Row(row))?;
        }
        Ok(self.conn.changes() as i64)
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

    fn journal_end(&self, run: &str) -> Result<u64> {
        Ok(self.one("SELECT coalesce(max(seq), 0) FROM journal WHERE run = ?", &[P::T(run)], |r| r.int(0))?.unwrap_or(0) as u64)
    }
    fn know(&self, run: &str, seq: u64) {
        let known = &mut self.group.borrow_mut().known;
        if known.len() > 50_000 {
            known.clear();
        }
        known.insert(run.into(), seq);
    }
    /// Inside a transaction: write a row that stands for the journal up to `seq`; it never replaces one that stands
    /// for more.
    fn write_index(&self, r: &RunIndexRow, seq: u64) -> Result<()> {
        let (ended, summary, deadline) = (r.ended_at.map_or(P::N, num), r.summary.as_deref().map_or(P::N, P::T), r.deadline.map_or(P::N, num));
        // Where the row's kind of wait comes in a list of waiting runs. Null: it isn't waiting.
        let waiting_on = r.waiting_on.as_deref().map_or(P::N, |on| P::I(wait_rank(Some(on)) as i64));
        // The usual change (a step went by) touches no indexed column: this leaves the five indexes alone. No row
        // changed: the full statement below runs.
        let touched = self.change(
            "UPDATE runs SET updated_at = ?, ended_at = ?, summary = ?, steps = ?, seq = ?, deadline = ?, waiting_on = ?
             WHERE run = ? AND seq <= ? AND scope = ? AND workflow = ? AND graph_version = ? AND status = ? AND started_at = ?",
            &[num(r.updated_at), ended, summary, P::I(r.steps as i64), P::I(seq as i64), deadline, waiting_on, P::T(&r.run), P::I(seq as i64), P::T(&r.scope), P::T(&r.workflow), P::T(&r.graph_version), P::T(&r.status), num(r.started_at)],
        )?;
        if touched == 1 {
            return Ok(());
        }
        self.change(
            "INSERT INTO runs (run, scope, workflow, graph_version, status, failed, started_at, updated_at, ended_at, summary, steps, seq, deadline, waiting_on, stale)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
             ON CONFLICT (run) DO UPDATE SET scope = excluded.scope, workflow = excluded.workflow,
               graph_version = excluded.graph_version, status = excluded.status, failed = excluded.failed,
               started_at = excluded.started_at, updated_at = excluded.updated_at, ended_at = excluded.ended_at,
               summary = excluded.summary, steps = excluded.steps, seq = excluded.seq, deadline = excluded.deadline,
               waiting_on = excluded.waiting_on
             WHERE runs.seq <= excluded.seq",
            &[P::T(&r.run), P::T(&r.scope), P::T(&r.workflow), P::T(&r.graph_version), P::T(&r.status), P::I((r.status == "failed") as i64), num(r.started_at), num(r.updated_at), ended, summary, P::I(r.steps as i64), P::I(seq as i64), deadline, waiting_on],
        )?;
        self.change("DELETE FROM unindexed WHERE run = ?", &[P::T(&r.run)])?;
        Ok(())
    }
    /// Inside a transaction: the row has caught up with the journal.
    fn settle(&self, run: &str) -> Result<()> {
        self.change("UPDATE runs SET stale = 0 WHERE run = ? AND stale = 1 AND seq >= (SELECT coalesce(max(seq), 0) FROM journal WHERE run = ?)", &[P::T(run), P::T(run)]).map(|_| ())
    }
    /// Write the index rows still in memory (group commit). Dropping the connection calls it. Err (busy): they stay
    /// in memory for the next append, list or call.
    pub fn flush_index(&self) -> Result<()> {
        if self.group.borrow().pending.is_empty() {
            return Ok(());
        }
        self.tx(|| {
            for (run, (row, seq)) in &self.group.borrow().pending {
                self.write_index(row, *seq)?;
                self.settle(run)?;
            }
            Ok(())
        })?;
        self.group.borrow_mut().pending.clear();
        Ok(())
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
  seq INTEGER NOT NULL DEFAULT 0, stale INTEGER NOT NULL DEFAULT 0, deadline INTEGER, waiting_on INTEGER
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
CREATE TABLE IF NOT EXISTS leases (name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL) WITHOUT ROWID;
";

/// Open (or make) a runs file. ":memory:" works for tests.
pub fn open(path: &str) -> Result<Rc<Db>> {
    let db = Db::open(path)?;
    if path != ":memory:" {
        db.exec("PRAGMA journal_mode = WAL")?;
    }
    db.exec("PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -32000")?;
    db.tx(|| {
        db.exec(SCHEMA)?;
        // Files from before a waiting run's row said its deadline.
        if db.one("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'deadline'", &[], |_| ())?.is_none() {
            db.exec("ALTER TABLE runs ADD COLUMN deadline INTEGER")?;
        }
        // And from before it said what it waits on, as its place in the list (wait_rank). Old rows are left without.
        if db.one("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'waiting_on'", &[], |_| ())?.is_none() {
            db.exec("ALTER TABLE runs ADD COLUMN waiting_on INTEGER")?;
        }
        db.exec(&format!("CREATE INDEX IF NOT EXISTS runs_waiting ON runs ({WAITING_SQL_KEY}) WHERE status = 'waiting'"))?;
        Ok(())
    })?;
    let db = Rc::new(db);
    // Index rows an append left behind (a crash between an append and its index write) are rebuilt from the journal.
    let _ = SqliteStore(db.clone()).reconcile();
    Ok(db)
}

const INDEX_COLUMNS: &str = "run, scope, workflow, graph_version, status, started_at, updated_at, ended_at, summary, steps, deadline, waiting_on";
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
        deadline: (!r.is_null(10)).then(|| r.float(10)),
        waiting_on: (!r.is_null(11)).then(|| WAIT_ORDER.get(r.int(11) as usize).map(|on| on.to_string())).flatten(),
    }
}

pub struct SqliteStore(pub Rc<Db>);
impl SqliteStore {
    /// Rebuild, from its journal, every index row an append left behind. Returns how many rows it wrote.
    pub fn reconcile(&self) -> Result<usize> {
        let mut behind = Vec::new();
        self.0.run("SELECT run FROM unindexed UNION SELECT run FROM runs WHERE stale = 1", &[], &mut |r| Ok(behind.push(r.text(0).to_string())))?;
        let mut mended = 0;
        for run in behind {
            if self.0.group.borrow().pending.contains_key(&run) {
                continue; // its row is in memory, on its way
            }
            let Ok(entries) = self.read(&run, 0, None) else { continue };
            let Ok(Some(st)) = replay(entries.iter(), &permissive) else { continue };
            let seq = entries.last().map_or(0, |e| e.seq);
            mended += self.0.tx(|| {
                if self.0.journal_end(&run)? != seq {
                    return Ok(0); // another process is writing it: its own index write is on its way
                }
                self.0.write_index(&st.index_row(), seq)?;
                self.0.settle(&run).map(|_| 1)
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
        // Index rows waiting to be written go in this transaction too. They stay written when the append conflicts.
        let end = self.0.tx(|| {
            let actual = self.0.journal_end(run)?;
            let conflict = actual != expect_seq;
            for (id, (row, seq)) in &self.0.group.borrow().pending {
                self.0.write_index(row, *seq)?;
                // This run's row is about to fall behind again: its mark stays.
                if conflict || id != run {
                    self.0.settle(id)?;
                }
            }
            if conflict {
                return Ok(Err(actual));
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
            Ok(Ok(expect_seq + lines.len() as u64))
        })?;
        self.0.group.borrow_mut().pending.clear();
        self.0.know(run, end.unwrap_or_else(|actual| actual));
        end.map_err(|actual| Error::JournalConflict { run: run.into(), expected: expect_seq, actual })
    }
    fn read(&self, run: &str, after_seq: u64, limit: Option<usize>) -> Result<Vec<Entry>> {
        let mut out = Vec::new();
        self.read_lines(run, after_seq, limit.unwrap_or(usize::MAX), &mut |line| {
            out.push(buffaflow_core::json::from_str(line).map_err(|e| bad(&format!("journal of {run}"), e))?);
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
        let seq = self.0.journal_end(run)?;
        self.0.know(run, seq);
        Ok(seq)
    }
    fn put_index(&self, row: &RunIndexRow) -> Result<()> {
        let known = self.0.group.borrow().known.get(&row.run).copied();
        let seq = match known {
            Some(seq) => seq,
            None => self.last_seq(&row.run)?,
        };
        // Only steps and updated_at moved: it can wait for the next append's transaction. Anything a list filters or
        // shows a person (a status, an end, a summary, a deadline, what it waits on), and a run's first row, is in the file before this returns.
        let small = {
            let last = &mut self.0.group.borrow_mut().last;
            if last.len() > 20_000 {
                last.clear();
            }
            last.insert(row.run.clone(), row.clone()).is_some_and(|prev| {
                prev.status == row.status && prev.ended_at == row.ended_at && prev.summary == row.summary && prev.deadline == row.deadline && prev.waiting_on == row.waiting_on && prev.scope == row.scope && prev.workflow == row.workflow && prev.graph_version == row.graph_version && prev.started_at == row.started_at
            })
        };
        if small {
            self.0.group.borrow_mut().pending.insert(row.run.clone(), (row.clone(), seq));
            return Ok(());
        }
        self.0.group.borrow_mut().pending.remove(&row.run);
        self.0.tx(|| {
            self.0.write_index(row, seq)?;
            self.0.settle(&row.run)
        })
    }
    fn get_index(&self, run: &str) -> Result<Option<RunIndexRow>> {
        if let Some((row, _)) = self.0.group.borrow().pending.get(run) {
            return Ok(Some(row.clone()));
        }
        self.0.one(&format!("SELECT {INDEX_COLUMNS} FROM runs WHERE run = ?"), &[P::T(run)], index_row)
    }
    /// Newest first (failed first when asked), by keyset: the cursor is the last row's place, as the TS store's.
    /// With order "waiting": waiting runs by `WAITING_SQL_KEY`, the cursor the last row's key, as the TS store's.
    fn list_runs(&self, q: &ListRunsQuery) -> Result<RunsPage> {
        self.0.flush_index()?;
        let mut wher: Vec<String> = Vec::new();
        let mut params: Vec<P> = Vec::new();
        if q.order.as_deref() == Some("waiting") {
            // written in, not passed, so the index over waiting rows only can serve it
            wher.push("status = 'waiting'".into());
            if let Some(scope) = &q.scope {
                wher.push("scope = ?".into());
                params.push(P::T(scope));
            }
            if let Some(workflow) = &q.workflow {
                wher.push("workflow = ?".into());
                params.push(P::T(workflow));
            }
            if let Some(kinds) = q.waiting_on.as_ref().filter(|k| !k.is_empty()) {
                wher.push(format!("waiting_on IN ({})", vec!["?"; kinds.len()].join(", ")));
                params.extend(kinds.iter().map(|on| P::I(wait_rank(Some(on)) as i64)));
            }
            let after = q.cursor.as_ref().filter(|c| !c.is_empty()).map(|c| WaitingKey::from_cursor(c)).transpose()?;
            if let Some(a) = &after {
                wher.push(format!("({WAITING_SQL_KEY}) > (?, ?, ?, ?)"));
                params.extend([P::I(a.k as i64), num(a.d), num(a.u), P::T(&a.r)]);
            }
            let limit = (q.limit.unwrap_or(50.0).trunc() as i64).clamp(1, 500);
            params.push(P::I(limit + 1));
            let mut runs = Vec::new();
            self.0.run(&format!("SELECT {INDEX_COLUMNS} FROM runs WHERE {} ORDER BY {WAITING_SQL_KEY} LIMIT ?", wher.join(" AND ")), &params, &mut |r| Ok(runs.push(index_row(r))))?;
            let more = runs.len() as i64 > limit;
            runs.truncate(limit as usize);
            return Ok(RunsPage { cursor: runs.last().filter(|_| more).map(|last| WaitingKey::of(last).cursor()), runs });
        }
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
            let c: Value = crate::util::base64url_decode(c).and_then(|b| buffaflow_core::json::from_slice(&b).ok()).unwrap_or(Value::Null);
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
            let mut c = buffaflow_core::json::json!({ "t": last.started_at, "r": last.run });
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
            out.insert(r.text(0).into(), buffaflow_core::json::from_str(r.text(1)).map_err(|e| bad("shared state", e))?);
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

// ---------- the lease: one process drives a run at a time ----------

/// How long a lease outlives a holder that died. A live holder renews each of its leases every third of it.
pub const LEASE_MS: f64 = 10_000.0;

/// Which runs this process drives. A row of `leases` (the TS store's table) named `drive:<run>` says who may call
/// the engine to change that run: `owner` until `expires`. A process takes it before it starts, wakes, signals or
/// answers a run, renews it while the run has work out, and gives it back when the run goes quiet or the process
/// ends; one whose holder died is free again `LEASE_MS` later. Times are the wall clock's: processes must agree.
///
/// The name is not the TS store's `run:<run>`: that one is held for one transaction, and a TS process waits for it
/// without end, so a run this binary drives for minutes would hang a TS command instead of refusing it.
pub struct Leases {
    db: Rc<Db>,
    /// `<pid>:<random>`: shown to whoever is refused.
    pub owner: String,
    /// The runs held, and when each was last renewed.
    held: RefCell<HashMap<String, f64>>,
}
fn wall_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}
impl Leases {
    pub fn new(db: Rc<Db>) -> Leases {
        Leases { db, owner: format!("{}:{}", std::process::id(), crate::util::ulid(wall_ms())), held: Default::default() }
    }
    /// Take the run's lease, or keep it. Err: who has it.
    pub fn take(&self, run: &str) -> Result<std::result::Result<(), String>> {
        self.take_at(run, wall_ms())
    }
    /// `take` at a given time (ms), for tests.
    pub fn take_at(&self, run: &str, now: f64) -> Result<std::result::Result<(), String>> {
        let name = format!("drive:{run}");
        let renewed = self.held.borrow().get(run).copied();
        if let Some(renewed) = renewed {
            if now - renewed <= LEASE_MS / 3.0 {
                return Ok(Ok(()));
            }
            if self.db.change("UPDATE leases SET expires = ? WHERE name = ? AND owner = ? AND expires > ?", &[num(now + LEASE_MS), P::T(&name), P::T(&self.owner), num(now)])? == 1 {
                self.held.borrow_mut().insert(run.into(), now);
                return Ok(Ok(()));
            }
            self.held.borrow_mut().remove(run); // it ran out (this process stood still): anyone may have it now
        }
        let took = self.db.change(
            "INSERT INTO leases (name, owner, expires) VALUES (?, ?, ?)
             ON CONFLICT (name) DO UPDATE SET owner = excluded.owner, expires = excluded.expires WHERE leases.expires <= ?",
            &[P::T(&name), P::T(&self.owner), num(now + LEASE_MS), num(now)],
        )?;
        if took == 1 {
            self.held.borrow_mut().insert(run.into(), now);
            return Ok(Ok(()));
        }
        let owner = self.db.one("SELECT owner FROM leases WHERE name = ?", &[P::T(&name)], |r| r.text(0).to_string())?;
        Ok(Err(owner.unwrap_or_default()))
    }
    /// Renew every lease that is a third of the way to running out. Call it at least that often.
    pub fn renew(&self) {
        let now = wall_ms();
        let due: Vec<String> = self.held.borrow().iter().filter(|(_, at)| now - **at > LEASE_MS / 3.0).map(|(run, _)| run.clone()).collect();
        for run in due {
            let _ = self.take(&run);
        }
    }
    pub fn holds(&self, run: &str) -> bool {
        self.held.borrow().contains_key(run)
    }
    pub fn held(&self) -> Vec<String> {
        self.held.borrow().keys().cloned().collect()
    }
    pub fn give_back(&self, run: &str) {
        if self.held.borrow_mut().remove(run).is_some() {
            let _ = self.db.change("DELETE FROM leases WHERE name = ? AND owner = ?", &[P::T(&format!("drive:{run}")), P::T(&self.owner)]);
        }
    }
}
impl Drop for Leases {
    fn drop(&mut self) {
        for run in self.held() {
            self.give_back(&run);
        }
    }
}
