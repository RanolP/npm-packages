use crate::AnyError;
use crate::external::External;
use crate::modules::{self, KatsudouLoader};
use crate::node::{fs_ops, overlay::Overlay, ported::sys::NodeEnv};
use rusqlite::Connection;
use std::collections::HashMap;
use crate::intent::IntentDb;
use crate::invocation::{self, Shared, Start};
use crate::journal::Entry;
use deno_core::serde_v8::{self, JsBuffer, ToJsBuffer};
use deno_core::{JsRuntime, RuntimeOptions, v8};
use serde_json::Value;
use std::cell::RefCell;
use std::rc::Rc;

pub(crate) enum Outcome {
    Completed(Value),
    Failed(String),
}

pub(crate) struct InvokeResult {
    pub(crate) outcome: Outcome,
    /// Journal entries recorded but not yet flushed; the caller flushes them with the response.
    pub(crate) buffered: Vec<Entry>,
}

pub(crate) struct Isolate {
    runtime: JsRuntime,
    shared: Shared,
    client: Option<invocation::Client>,
    overlay: Rc<RefCell<Overlay>>,
}

impl Isolate {
    /// `connection` is the actor db the overlay lives in; `env` is the process.env the actor sees.
    pub(crate) async fn load(bundle: &str, connection: Rc<Connection>, env: HashMap<String, String>, external: External) -> Result<Self, AnyError> {
        let mut extensions = vec![invocation::extension(), crate::process::extension(), modules::extension()];
        extensions.extend(crate::node::extensions());
        let wrappers = Rc::new(RefCell::new(HashMap::new()));
        let has_modules = external.modules.is_some();
        let mut runtime = JsRuntime::new(RuntimeOptions {
            extensions,
            module_loader: Some(Rc::new(KatsudouLoader { wrappers: wrappers.clone() })),
            ..Default::default()
        });
        let shared: Shared = Rc::new(RefCell::new(None));
        let overlay = {
            let state = runtime.op_state();
            let mut state = state.borrow_mut();
            state.put(shared.clone());
            state.put(NodeEnv(env));
            state.put(external);
            fs_ops::install(&mut state, connection)
        };
        runtime.execute_script("<katsudou_shim>", include_str!("shim.js"))?;
        // A bare deno_core runtime has no structuredClone, which @mekakucity/actors' state capture calls.
        runtime.execute_script(
            "<bootstrap>",
            "globalThis.structuredClone = (value) => Deno.core.structuredClone(value);",
        )?;
        runtime.execute_script("<katsudou_bootstrap>", include_str!("node/js/bootstrap.js"))?;
        if has_modules {
            runtime.execute_script("<katsudou_modules>", include_str!("js/modules.js"))?;
            // Each bare import the bundle makes is required now, in the isolate; the loader serves a wrapper over its exports.
            for name in modules::bare_imports(bundle) {
                let call = format!(
                    "(() => {{ try {{ return globalThis.__kModules.prepare({0}); }} catch (error) {{ if (error?.code === 'MODULE_NOT_FOUND') return null; throw error; }} }})()",
                    serde_json::to_string(&name)?
                );
                if let Some(keys) = eval(&mut runtime, call)?.as_array() {
                    let keys: Vec<String> = keys.iter().filter_map(|key| key.as_str().map(str::to_owned)).collect();
                    wrappers.borrow_mut().insert(modules::wrapper_specifier(&name), modules::wrapper_source(&name, &keys));
                }
            }
        }
        // The bundle is an ES module; node:* imports resolve through the lazily loaded polyfills.
        let specifier = deno_core::ModuleSpecifier::parse("file:///actor/bundle.js")?;
        let module = runtime.load_main_es_module_from_code(&specifier, bundle.to_owned()).await?;
        let evaluated = runtime.mod_evaluate(module);
        runtime.run_event_loop(Default::default()).await?;
        evaluated.await?;
        Ok(Self { runtime, shared, client: None, overlay })
    }

    pub(crate) fn overlay(&self) -> Rc<RefCell<Overlay>> {
        self.overlay.clone()
    }

    /// Builds the actor, restoring its @state from `snapshot` when one is stored.
    pub(crate) fn create(
        &mut self,
        actor_type: &str,
        actor_id: &str,
        snapshot: Option<Vec<u8>>,
    ) -> Result<(), AnyError> {
        if let Some(bytes) = snapshot {
            deno_core::scope!(scope, self.runtime);
            let global = scope.get_current_context().global(scope);
            let key = v8::String::new(scope, "__katsudouSnapshot").ok_or("v8 string")?;
            let value = serde_v8::to_v8(scope, ToJsBuffer::from(bytes))?;
            global.set(scope, key.into(), value);
        }
        let create = format!(
            "globalThis.__katsudouCreate({}, {}, globalThis.__katsudouSnapshot); delete globalThis.__katsudouSnapshot;",
            serde_json::to_string(actor_type)?,
            serde_json::to_string(actor_id)?,
        );
        self.runtime.execute_script("<create_actor>", create)?;
        Ok(())
    }

    /// The actor's serialized @state, as captured by the TS glue.
    pub(crate) fn capture(&mut self) -> Result<Vec<u8>, AnyError> {
        let global = self
            .runtime
            .execute_script("<capture_state>", "globalThis.__katsudouCapture()")?;
        deno_core::scope!(scope, self.runtime);
        let local = v8::Local::new(scope, global);
        let buffer: JsBuffer = serde_v8::from_v8(scope, local)?;
        Ok(buffer.to_vec())
    }

    pub(crate) fn describe(
        &mut self,
        actor_type: &str,
        action: &str,
    ) -> Result<Option<String>, AnyError> {
        let expression = format!(
            "globalThis.__katsudouDescribe({}, {})",
            serde_json::to_string(actor_type)?,
            serde_json::to_string(action)?,
        );
        let result = eval(&mut self.runtime, expression)?;
        Ok(result.as_str().map(str::to_owned))
    }

    /// Runs one action as invocation `start.id`: journaled ops replay from `start.recorded`, then go live.
    pub(crate) async fn invoke(
        &mut self,
        action: &str,
        args: &Value,
        db: Rc<IntentDb>,
        id: String,
        seed: [u8; 32],
        recorded: Vec<Entry>,
    ) -> InvokeResult {
        let client = self.client.get_or_insert_with(invocation::new_client).clone();
        let mut receiver = invocation::begin(&self.shared, Start { db, id, seed, recorded, client });
        let outcome = match self.drive(&mut receiver, action, args).await {
            Ok(outcome) => outcome,
            Err(error) => Outcome::Failed(error.to_string()),
        };
        // A failure an op flagged wins even when user code swallowed the exception.
        let outcome = match invocation::failure(&self.shared) {
            Some(reason) => Outcome::Failed(reason),
            None => outcome,
        };
        let buffered = invocation::finish(&self.shared);
        let _ = self.runtime.execute_script("<reset>", "globalThis.__kReset()");
        InvokeResult { outcome, buffered }
    }

    async fn drive(
        &mut self,
        receiver: &mut tokio::sync::mpsc::UnboundedReceiver<invocation::Done>,
        action: &str,
        args: &Value,
    ) -> Result<Outcome, AnyError> {
        let expression = format!(
            "globalThis.__katsudouResult = undefined; Promise.resolve(globalThis.__katsudouInvoke({}, {})).then(value => {{ globalThis.__katsudouResult = {{ ok: true, value }}; }}, error => {{ globalThis.__katsudouResult = {{ ok: false, error: String(error?.message ?? error) }}; }});",
            serde_json::to_string(action)?,
            serde_json::to_string(args)?,
        );
        self.runtime.execute_script("<invoke_actor>", expression)?;
        loop {
            // Drains microtasks; there are no async ops, so this returns as soon as JS is quiescent.
            self.runtime.run_event_loop(Default::default()).await?;
            if let Some(reason) = invocation::failure(&self.shared) {
                return Ok(Outcome::Failed(reason));
            }
            let envelope = eval(&mut self.runtime, "globalThis.__katsudouResult ?? null".to_owned())?;
            if let Some(ok) = envelope.get("ok").and_then(Value::as_bool) {
                if let Some(reason) = invocation::unconsumed(&self.shared) {
                    return Ok(Outcome::Failed(reason));
                }
                if ok {
                    return Ok(Outcome::Completed(envelope.get("value").cloned().unwrap_or(Value::Null)));
                }
                let message = envelope.get("error").and_then(Value::as_str).unwrap_or("Actor action failed");
                return Ok(Outcome::Failed(message.to_owned()));
            }
            let event = match invocation::next_event(&self.shared, receiver).await {
                Ok(event) => event,
                Err(reason) => return Ok(Outcome::Failed(reason)),
            };
            self.runtime
                .execute_script("<dispatch>", format!("globalThis.__kDispatch({event})"))?;
        }
    }
}

pub(crate) fn eval(runtime: &mut JsRuntime, code: String) -> Result<Value, AnyError> {
    let global = runtime.execute_script("<eval>", code)?;
    deno_core::scope!(scope, runtime);
    let local = v8::Local::new(scope, global);
    Ok(serde_v8::from_v8::<Value>(scope, local)?)
}
