//! `@buffaflow/native`: the Rust core in Node, as a skeleton of the SDK. JSON text crosses the boundary, as it
//! does for the wasm module: a graph, a host file and a step's request and result are the contract's JSON.
use buffaflow_core::embed::run_once;
use buffaflow_core::testing::run_fixture;
use buffaflow_core::{parse_js, to_json};
use napi::bindgen_prelude::Function;
use napi::{Error, Result};
use napi_derive::napi;
use buffaflow_core::json::json;

fn js<T, E: std::fmt::Display>(r: std::result::Result<T, E>) -> Result<T> {
    r.map_err(|e| Error::from_reason(e.to_string()))
}

/// Run a test graph with its host file (testdata/graphs/<name>.json and .host.json) on the memory backend: the
/// journal's export, which must be the golden file's bytes.
#[napi]
pub fn run_fixture_journal(name: String, graph: String, host: String) -> Result<String> {
    Ok(js(run_fixture(&name, &js(parse_js(&graph))?, &js(parse_js(&host))?))?.journal)
}

/// Run a graph once, every host step answered by `step`: it is given a StepRequest's JSON and returns a
/// StepResult's (`{"done":{"outputs":{…}}}`). `nodeTypes` is a host file's `nodeTypes`. Returns
/// `{"run","status","journal"}` as JSON.
#[napi]
pub fn run_graph(graph: String, input: String, node_types: String, step: Function<String, String>) -> Result<String> {
    let (graph, input, types) = (js(parse_js(&graph))?, js(parse_js(&input))?, js(parse_js(&node_types))?);
    let mut thrown = None;
    let out = run_once(&graph, Some(input), Some(&types), &mut |req| {
        // What the function throws, or returns that isn't JSON, fails the step; the first such error is rethrown.
        match step.call(to_json(req)).and_then(|text| js(parse_js(&text))) {
            Ok(result) => result,
            Err(e) => {
                let message = e.reason.clone();
                thrown.get_or_insert(e);
                json!({ "failed": { "message": message, "retryable": false } })
            }
        }
    });
    if let Some(e) = thrown {
        return Err(e);
    }
    let out = js(out)?;
    Ok(to_json(&json!({ "run": out.run, "status": out.status, "journal": out.journal })))
}
