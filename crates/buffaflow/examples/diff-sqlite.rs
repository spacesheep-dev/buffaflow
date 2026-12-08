//! The Rust half of the TS↔Rust differential runner (crates/diff.ts --store sqlite): as the core's `diff` example,
//! with every job's journals kept in a fresh SQLite store.
use buffaflow::sqlite::{open, SqliteStore};
use buffaflow_core::Store;
use std::rc::Rc;

fn main() {
    buffaflow_core::testing::diff::main(&|| Some(Rc::new(SqliteStore(open(":memory:").expect("sqlite"))) as Rc<dyn Store>));
}
