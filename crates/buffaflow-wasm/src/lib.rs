//! The core as one wasm module with no imports, to measure it (size, cold start) and to show the shape a real wrapper
//! takes: plain JSON in, plain JSON out. `job` answers what the differential runner asks (crates/diff.ts): a fixture
//! run on the memory backend, or a graph check. A Worker's wrapper would hand in its store and host the same way.
use buffaflow_core::testing::{run_fixture, test_node_type};
use buffaflow_core::*;
use serde_json::json;

/// `len` bytes for the caller to write a job into; `job` frees them.
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()) as *mut u8
}

/// Run the job at `ptr`. The answer's place and length come back as one number (ptr * 2^32 + len); `free` it after.
/// # Safety
/// `ptr` and `len` are what `alloc` gave, filled with UTF-8 JSON.
#[no_mangle]
pub unsafe extern "C" fn job(ptr: *mut u8, len: usize) -> u64 {
    let input = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let answer = parse_js(&String::from_utf8_lossy(&input)).and_then(|job| match job["kind"].as_str() {
        #[cfg(feature = "bench")]
        Some("bench") => bench(&job),
        Some("check") => Ok(json!({ "problems": check_graph(&job["graph"], &|name| test_node_type(job["host"].get("nodeTypes"), name)) })),
        _ => run_fixture(job["name"].as_str().unwrap_or(""), &job["graph"], &job["host"]).map(|r| json!({ "journal": r.journal })),
    });
    let out = to_json(&answer.unwrap_or_else(|e| json!({ "error": e.to_string(), "code": e.code() }))).into_bytes().into_boxed_slice();
    let len = out.len() as u64;
    (Box::into_raw(out) as *mut u8 as u64) << 32 | len
}

/// # Safety
/// `ptr` and `len` are what `job` answered.
#[no_mangle]
pub unsafe extern "C" fn free(ptr: *mut u8, len: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
}

/// bench/run.ts's scenarios, for a caller that times each call (the module has no clock). What is timed is one call:
/// "start" (a whole run: the host answers at once) or "wake" (a new engine over the parked run's store: a replay).
/// What isn't is done in calls of its own: "prepare" (a fresh store, engine and request for `scenario`) before a
/// start, and "rest" (drop the engine a wake made) after a wake.
#[cfg(feature = "bench")]
fn bench(job: &serde_json::Value) -> Result<serde_json::Value> {
    use buffaflow_core::memory::MemoryBackend;
    use buffaflow_core::testing::bench::{host, request};
    #[derive(Default)]
    struct Kept {
        request: Option<StartRequest>,
        engines: Vec<Engine>,
        backend: Option<MemoryBackend>,
        run: String,
    }
    thread_local!(static KEPT: std::cell::RefCell<Kept> = Default::default());
    KEPT.with_borrow_mut(|kept| {
        match job["do"].as_str() {
            Some("prepare") => {
                let backend = MemoryBackend::new(None);
                *kept = Kept {
                    request: Some(request(job["scenario"].as_str().unwrap_or(""))),
                    engines: vec![Engine::new(backend.deps(host()), Options::default())],
                    backend: Some(backend),
                    run: String::new(),
                };
                return Ok(json!({}));
            }
            Some("rest") => {
                kept.engines.truncate(1);
                return Ok(json!({}));
            }
            _ => {}
        }
        let (Some(backend), Some(engine)) = (&kept.backend, kept.engines.first_mut()) else { return Err(Error::Invalid("prepare first".into())) };
        match (job["do"].as_str(), kept.request.take()) {
            (Some("start"), Some(request)) => kept.run = engine.start(request)?.run,
            (Some("wake"), _) => {
                let mut engine = Engine::new(backend.deps(host()), Options::default());
                engine.wake(&kept.run)?;
                kept.engines.push(engine);
            }
            _ => return Err(Error::Invalid("prepare, start, wake or rest".into())),
        }
        Ok(json!({ "entries": backend.store.last_seq(&kept.run)?, "status": backend.store.get_index(&kept.run)?.map(|row| row.status) }))
    })
}
