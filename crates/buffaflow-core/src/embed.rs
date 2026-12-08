//! The smallest embedding of the engine, which the SDK skeletons wrap (crates/buffaflow-napi, crates/buffaflow-py):
//! one run on the memory backend, with every host step handed to the caller's function. The host answers later
//! (`run_step` gives None), so the function is called outside the engine's transaction, one step at a time, and can
//! be a callback in another language. Time is a fake clock, moved to each wake: retries and timeouts happen at once.
use crate::memory::MemoryBackend;
use crate::testing::test_node_type;
use crate::*;
use crate::json::Value;
use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::Rc;

/// The host steps the engine has asked for and nobody has answered yet, each with the engine's number for the call.
type Asked = Rc<RefCell<VecDeque<(StepRequest, u64)>>>;

struct LaterHost {
    types: Option<Value>,
    asked: Asked,
}
impl Host for LaterHost {
    fn node_type(&self, name: &str) -> Option<NodeTypeInfo> {
        test_node_type(self.types.as_ref(), name)
    }
    fn run_step(&self, req: &StepRequest, run_seq: u64) -> Option<Value> {
        self.asked.borrow_mut().push_back((req.clone(), run_seq));
        None
    }
}

pub struct Outcome {
    pub run: String,
    /// "done", "failed", "cancelled", or "waiting" when the run waits on a signal nobody will send here.
    pub status: String,
    /// The export: a header line, then one line per entry.
    pub journal: String,
}

/// Start `graph` with `input` and carry it on until it ends or waits on something outside. `node_types` is a host
/// file's `nodeTypes` (testdata/graphs/*.host.json); `step` answers one StepRequest with a StepResult
/// (`{"done":{"outputs":{…}}}`, `{"failed":{…}}`, `{"wait":{…}}`).
pub fn run_once(graph: &Value, input: Option<Value>, node_types: Option<&Value>, step: &mut dyn FnMut(&StepRequest) -> Value) -> Result<Outcome> {
    let backend = MemoryBackend::new(None);
    let asked: Asked = Default::default();
    let mut engine = Engine::new(backend.deps(LaterHost { types: node_types.cloned(), asked: asked.clone() }), Options::default());
    let run = engine.start(StartRequest { scope: "embed".into(), workflow: None, graph: graph.clone(), input, start_key: None, actor: None, trace: None })?.run;
    let mut status = String::new();
    for _guard in 0..1_000_000 {
        let next = asked.borrow_mut().pop_front();
        if let Some((req, run_seq)) = next {
            let result = step(&req);
            engine.answer(&run, &req.step, run_seq, result)?;
            continue;
        }
        status = engine.get_run(&run)?.map_or(String::new(), |v| v.index.status);
        if matches!(status.as_str(), "done" | "failed" | "cancelled") {
            break;
        }
        let Some((_, at)) = backend.timer.next() else { break };
        backend.clock.set(at);
        backend.timer.take(backend.clock.now()).iter().try_for_each(|due| engine.wake(due))?;
    }
    Ok(Outcome { journal: engine.export_journal(&run)?, run, status })
}
