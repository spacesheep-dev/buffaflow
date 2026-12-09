//! Buffaflow's core: the contract, the graph checker and the deterministic stepper.
//! No I/O and no async runtime: a store, a timer, a clock and a host are handed in as traits.
pub mod check;
pub mod contract;
pub mod engine;
pub mod json;
pub mod listing;
pub mod memory;
pub mod plan;
pub mod protos;
pub mod refs;
pub mod state;
pub mod testing;
pub mod util;

pub use check::{check_graph, flow_node_types, is_extra_exec_out, is_not_a_choice, is_type_mismatch, is_unwired_ref, types_fit, EXEC_OUTS};
pub use contract::*;
pub use engine::{route_matches, Deps, Engine, Options};
pub use protos::node_types_from;
pub use plan::{compile, downstream, Plan, MAX_ITEMS, MAX_ITEMS_BYTES};
pub use refs::{parse_ref, refs_in, Ref};
pub use state::{apply, replay, RunState};
pub use util::{is_secret_name, parse_duration, parse_js, redact, to_json, Error, Obj, Result};
