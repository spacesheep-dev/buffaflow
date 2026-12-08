//! The core as one wasm module for a Worker: raw exports (`alloc`, `free`, `call`), JSON text in linear memory, the
//! store, clock, random and node types as imports. README.md is its contract; api.rs is the ops.
//! With the `probe` feature it also has `job`: a fixture run on the memory backend with the limiter at hand, which is
//! what the API's runs are compared with (crates/wasm.mjs), and the bench jobs (`bench`).
mod api;
mod io;

// The exports keep their names only in the wasm module. Built natively (cargo test) a `free` by that name takes the
// place of the C library's, which the allocator calls: it then calls itself until the stack is gone.

/// `len` bytes for the caller to write a request into; `call` frees them.
#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()) as *mut u8
}

fn give(text: String) -> u64 {
    let out = text.into_bytes().into_boxed_slice();
    let len = out.len() as u64;
    (Box::into_raw(out) as *mut u8 as u64) << 32 | len
}

/// One request, one answer. The answer's place and length come back as one number (ptr * 2^32 + len); `free` it after.
/// # Safety
/// `ptr` and `len` are what `alloc` gave, filled with UTF-8 JSON.
#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub unsafe extern "C" fn call(ptr: *mut u8, len: usize) -> u64 {
    let input = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)).into_vec();
    give(api::call(input))
}

/// # Safety
/// `ptr` and `len` are what `call` answered.
#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub unsafe extern "C" fn free(ptr: *mut u8, len: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
}

/// Run the job at `ptr`: a fixture on the memory backend, or a graph check (what crates/diff.ts asks).
/// # Safety
/// As `call`.
#[cfg(feature = "probe")]
#[cfg_attr(target_arch = "wasm32", no_mangle)]
pub unsafe extern "C" fn job(ptr: *mut u8, len: usize) -> u64 {
    use buffaflow_core::testing::{run_fixture, test_node_type};
    use buffaflow_core::*;
    use buffaflow_core::json::json;
    let input = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let answer = parse_js(&String::from_utf8_lossy(&input)).and_then(|job| match job["kind"].as_str() {
        #[cfg(feature = "bench")]
        Some("bench") => bench(&job),
        Some("check") => Ok(json!({ "problems": check_graph(&job["graph"], &|name| test_node_type(job["host"].get("nodeTypes"), name)) })),
        _ => run_fixture(job["name"].as_str().unwrap_or(""), &job["graph"], &job["host"]).map(|r| json!({ "journal": r.journal })),
    });
    give(to_json(&answer.unwrap_or_else(|e| json!({ "error": e.to_string(), "code": e.code() }))))
}

/// bench/run.ts's scenarios, for a caller that times each call (the module has no clock). What is timed is one call:
/// "start" (a whole run: the host answers at once) or "wake" (a new engine over the parked run's store: a replay).
/// What isn't is done in calls of its own: "prepare" (a fresh store, engine and request for `scenario`) before a
/// start, and "rest" (drop the engine a wake made) after a wake.
#[cfg(feature = "bench")]
fn bench(job: &buffaflow_core::json::Value) -> buffaflow_core::Result<buffaflow_core::json::Value> {
    use buffaflow_core::*;
    use buffaflow_core::json::json;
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

#[cfg(test)]
mod tests {
    /// Natively: the exports' memory given and freed, and a request answered. `call` itself packs a 32-bit address
    /// into its answer, so only the wasm module can be called through it (crates/wasm.mjs does).
    #[test]
    fn memory_is_given_and_freed_and_a_request_answered() {
        unsafe {
            let ptr = super::alloc(64);
            std::ptr::write_bytes(ptr, 7, 64);
            super::free(ptr, 64);
        }
        let answer = String::from_utf8(super::api::call(br#"{"op":"flow_node_types"}"#.to_vec()).into_bytes()).unwrap();
        assert!(answer.contains("\"result\"") && !answer.contains("\"error\""), "{answer}");
        let bad = super::api::call(b"not json".to_vec());
        assert!(bad.contains("\"error\""), "{bad}");
    }
}
