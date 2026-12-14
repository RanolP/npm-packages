//! The setup every days JS heap outside an actor shares: the runtime extensions, the per-heap op state and the
//! bootstrap scripts. The test heap (test_stdio.rs) builds on it.
use crate::AnyError;
use crate::external::External;
use crate::invocation::Shared;
use crate::node::ported::sys::NodeEnv;
use crate::node::ported::worker::{WorkerConfig, WorkerState};
use deno_core::{JsRuntime, RuntimeOptions};
use std::cell::RefCell;
use std::rc::Rc;

/// The extensions of a heap; the caller sets the module loader.
pub(crate) fn options() -> RuntimeOptions {
    let mut extensions = vec![crate::invocation::extension(), crate::modules::extension()];
    extensions.extend(crate::node::extensions());
    RuntimeOptions { extensions, ..Default::default() }
}

/// The per-heap op state.
pub(crate) fn put_state(state: &mut deno_core::OpState, config: WorkerConfig) {
    let shared: Shared = Rc::new(RefCell::new(None));
    state.put(shared);
    state.put(NodeEnv(config.vars.clone()));
    state.put(External::new(None, None));
    let mut worker = WorkerState::default();
    worker.config = config;
    state.put(worker);
}

/// days' globals on top of the deno_core extensions. It reads no config and runs no user code.
pub(crate) fn bootstrap(runtime: &mut JsRuntime) -> Result<(), AnyError> {
    runtime.execute_script("<days_worker_prelude>", include_str!("node/js/worker_prelude.js"))?;
    runtime.execute_script("<days_bootstrap>", include_str!("node/js/bootstrap.js"))?;
    runtime.execute_script("<days_worker_globals>", include_str!("node/js/worker_globals.js"))?;
    Ok(())
}
