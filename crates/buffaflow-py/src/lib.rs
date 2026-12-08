//! `import buffaflow`: the Rust core in Python, as a skeleton of the SDK. JSON text crosses the boundary, as it
//! does for the wasm module and the Node addon.
use buffaflow_core::embed::run_once;
use buffaflow_core::testing::run_fixture;
use buffaflow_core::{parse_js, to_json};
use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use buffaflow_core::json::json;

fn py<T, E: std::fmt::Display>(r: Result<T, E>) -> PyResult<T> {
    r.map_err(|e| PyValueError::new_err(e.to_string()))
}

/// Run a test graph with its host file (testdata/graphs/<name>.json and .host.json) on the memory backend: the
/// journal's export, which must be the golden file's bytes.
#[pyfunction]
fn run_fixture_journal(name: &str, graph: &str, host: &str) -> PyResult<String> {
    Ok(py(run_fixture(name, &py(parse_js(graph))?, &py(parse_js(host))?))?.journal)
}

/// Run a graph once, every host step answered by `step`: it is given a StepRequest's JSON and returns a
/// StepResult's (`{"done":{"outputs":{…}}}`). `node_types` is a host file's `nodeTypes`. Returns
/// `(run, status, journal)`.
#[pyfunction]
fn run_graph(graph: &str, input: &str, node_types: &str, step: &Bound<'_, PyAny>) -> PyResult<(String, String, String)> {
    let (graph, input, types) = (py(parse_js(graph))?, py(parse_js(input))?, py(parse_js(node_types))?);
    let mut raised = None;
    let out = run_once(&graph, Some(input), Some(&types), &mut |req| {
        // What the function raises, or returns that isn't JSON, fails the step; the first such error is raised again.
        let answer = step.call1((to_json(req),)).and_then(|r| r.extract::<String>()).and_then(|text| py(parse_js(&text)));
        match answer {
            Ok(result) => result,
            Err(e) => {
                let message = e.to_string();
                raised.get_or_insert(e);
                json!({ "failed": { "message": message, "retryable": false } })
            }
        }
    });
    if let Some(e) = raised {
        return Err(e);
    }
    let out = py(out)?;
    Ok((out.run, out.status, out.journal))
}

#[pymodule]
#[pyo3(name = "buffaflow")]
fn buffaflow_module(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(run_fixture_journal, m)?)?;
    m.add_function(wrap_pyfunction!(run_graph, m)?)?;
    Ok(())
}
