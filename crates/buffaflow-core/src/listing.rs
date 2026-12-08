//! The order of a list of waiting runs (`ListRunsQuery.order` "waiting"), as packages/core/src/listing.ts has it:
//! the in-memory store sorts with it, and the SQLite store builds the same key from its columns.
use crate::contract::{ListRunsQuery, RunIndexRow};
use crate::json::{from_str, json, Value};
use crate::util::{to_json, Error, Result};
use std::cmp::Ordering;

/// What a run can wait on, in the list's order: questions first.
pub const WAIT_ORDER: [&str; 4] = ["answer", "event", "job", "time"];
/// Where a row with no deadline sorts: after every one that has one (JS's Number.MAX_SAFE_INTEGER).
pub const NO_DEADLINE: f64 = 9_007_199_254_740_991.0;
/// The columns a store with SQL orders waiting rows by: `waiting_on` holds `wait_rank` (null: it doesn't say).
pub const WAITING_SQL_KEY: &str = "coalesce(waiting_on, 4), coalesce(deadline, 9007199254740991), updated_at, run";

/// 0 for a question … 3 for a timer, and 4 for a row that doesn't say (written before rows said it): last.
pub fn wait_rank(on: Option<&str>) -> usize {
    on.and_then(|on| WAIT_ORDER.iter().position(|w| *w == on)).unwrap_or(WAIT_ORDER.len())
}

/// A waiting row's place in the list: kind, deadline, when it last moved, and its id to break ties. Also the cursor.
#[derive(Clone, Debug, PartialEq)]
pub struct WaitingKey {
    pub k: usize,
    pub d: f64,
    pub u: f64,
    pub r: String,
}
impl WaitingKey {
    pub fn of(row: &RunIndexRow) -> WaitingKey {
        WaitingKey { k: wait_rank(row.waiting_on.as_deref()), d: row.deadline.unwrap_or(NO_DEADLINE), u: row.updated_at, r: row.run.clone() }
    }
    pub fn cmp(&self, other: &WaitingKey) -> Ordering {
        self.k.cmp(&other.k).then(self.d.total_cmp(&other.d)).then(self.u.total_cmp(&other.u)).then_with(|| self.r.cmp(&other.r))
    }
    pub fn cursor(&self) -> String {
        to_json(&json!({ "k": self.k as f64, "d": self.d, "u": self.u, "r": self.r.as_str() }))
    }
    /// A cursor's key; an error when it isn't one of this order's.
    pub fn from_cursor(cursor: &str) -> Result<WaitingKey> {
        let c: Value = from_str(cursor).unwrap_or(Value::Null);
        match (c["k"].as_f64(), c["d"].as_f64(), c["u"].as_f64(), c["r"].as_str()) {
            (Some(k), Some(d), Some(u), Some(r)) => Ok(WaitingKey { k: k as usize, d, u, r: r.into() }),
            _ => Err(Error::Invalid("cursor: isn't one this engine gave".into())),
        }
    }
}

/// What ListRuns refuses, the same from every store: the waiting order with a filter it replaces, and a kind filter
/// without it.
pub fn check_list_query(q: &ListRunsQuery) -> Result<()> {
    let waiting = match q.order.as_deref() {
        None => false,
        Some("waiting") => true,
        Some(_) => return Err(Error::Invalid("order: \"waiting\" is the only order to ask for".into())),
    };
    let kinds = q.waiting_on.as_deref().unwrap_or(&[]);
    if waiting {
        if q.status.as_ref().is_some_and(|s| !s.is_empty()) {
            return Err(Error::Invalid("order \"waiting\" lists waiting runs only: leave out status".into()));
        }
        if q.before.is_some() {
            return Err(Error::Invalid("order \"waiting\" doesn't take before: page with cursor".into()));
        }
        if q.failed_first {
            return Err(Error::Invalid("order \"waiting\" doesn't take failedFirst".into()));
        }
    } else if !kinds.is_empty() {
        return Err(Error::Invalid("waitingOn needs order \"waiting\"".into()));
    }
    match kinds.iter().find(|on| !WAIT_ORDER.contains(&on.as_str())) {
        Some(on) => Err(Error::Invalid(format!("waitingOn: {on} isn't one of {}", WAIT_ORDER.join(", ")))),
        None => Ok(()),
    }
}
