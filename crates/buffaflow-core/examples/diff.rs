//! The Rust half of the TS↔Rust differential runner (crates/diff.ts), journals in memory: `testing::diff` has it.
fn main() {
    buffaflow_core::testing::diff::main(&|| None);
}
