// Ported from denoland/deno ext/napi/lib.rs @ 15e499e04b45 (MIT). Node-API C ABI for .node addons, owned by katsudou
// and exported from the binary (see build.rs). Trimmed: no uv loop, async work, threadsafe functions,
// external strings, permission checks, denort loader; GC finalizers are queued and never run (see Env::defer_gc_finalizer).
#![allow(non_camel_case_types, non_upper_case_globals, dead_code, clippy::missing_safety_doc)]

pub mod function;
pub mod js_native_api;
pub mod node_api;
pub mod util;
mod value;
pub(crate) mod call;

use core::ptr::NonNull;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap};
pub use std::ffi::CStr;
pub use std::os::raw::{c_char, c_void};
use std::path::PathBuf;
pub use std::ptr;
use std::rc::Rc;
use deno_core::OpState;
pub use deno_core::v8;
use libloading::os::unix::*;
pub use value::napi_value;

pub type napi_status = i32;
pub type napi_env = *mut c_void;
pub type napi_callback_info = *mut c_void;
pub type napi_deferred = *mut c_void;
pub type napi_ref = *mut c_void;
pub type napi_threadsafe_function = *mut c_void;
pub type napi_handle_scope = *mut c_void;
pub type napi_callback_scope = *mut c_void;
pub type napi_escapable_handle_scope = *mut c_void;
pub type napi_async_cleanup_hook_handle = *mut c_void;
pub type napi_async_work = *mut c_void;
pub type napi_async_context = *mut c_void;

pub const napi_ok: napi_status = 0;
pub const napi_invalid_arg: napi_status = 1;
pub const napi_object_expected: napi_status = 2;
pub const napi_string_expected: napi_status = 3;
pub const napi_name_expected: napi_status = 4;
pub const napi_function_expected: napi_status = 5;
pub const napi_number_expected: napi_status = 6;
pub const napi_boolean_expected: napi_status = 7;
pub const napi_array_expected: napi_status = 8;
pub const napi_generic_failure: napi_status = 9;
pub const napi_pending_exception: napi_status = 10;
pub const napi_cancelled: napi_status = 11;
pub const napi_escape_called_twice: napi_status = 12;
pub const napi_handle_scope_mismatch: napi_status = 13;
pub const napi_callback_scope_mismatch: napi_status = 14;
pub const napi_queue_full: napi_status = 15;
pub const napi_closing: napi_status = 16;
pub const napi_bigint_expected: napi_status = 17;
pub const napi_date_expected: napi_status = 18;
pub const napi_arraybuffer_expected: napi_status = 19;
pub const napi_detachable_arraybuffer_expected: napi_status = 20;
pub const napi_would_deadlock: napi_status = 21;
pub const napi_no_external_buffers_allowed: napi_status = 22;
pub const napi_cannot_run_js: napi_status = 23;

pub static ERROR_MESSAGES: &[&CStr] = &[
  c"",
  c"Invalid argument",
  c"An object was expected",
  c"A string was expected",
  c"A string or symbol was expected",
  c"A function was expected",
  c"A number was expected",
  c"A boolean was expected",
  c"An array was expected",
  c"Unknown failure",
  c"An exception is pending",
  c"The async work item was cancelled",
  c"napi_escape_handle already called on scope",
  c"Invalid handle scope usage",
  c"Invalid callback scope usage",
  c"Thread-safe function queue is full",
  c"Thread-safe function handle is closing",
  c"A bigint was expected",
  c"A date was expected",
  c"An arraybuffer was expected",
  c"A detachable arraybuffer was expected",
  c"Main thread would deadlock",
  c"External buffers are not allowed",
  c"Cannot run JavaScript",
];

pub const NAPI_AUTO_LENGTH: usize = usize::MAX;

/// `nm_version` value used by Node-API (N-API) modules. Legacy V8/nan addons
/// registered via `node_module_register` use `NODE_MODULE_VERSION` instead.
pub const NAPI_MODULE_VERSION: i32 = 1;


pub type napi_valuetype = i32;

pub const napi_undefined: napi_valuetype = 0;
pub const napi_null: napi_valuetype = 1;
pub const napi_boolean: napi_valuetype = 2;
pub const napi_number: napi_valuetype = 3;
pub const napi_string: napi_valuetype = 4;
pub const napi_symbol: napi_valuetype = 5;
pub const napi_object: napi_valuetype = 6;
pub const napi_function: napi_valuetype = 7;
pub const napi_external: napi_valuetype = 8;
pub const napi_bigint: napi_valuetype = 9;

pub type napi_threadsafe_function_release_mode = i32;

pub const napi_tsfn_release: napi_threadsafe_function_release_mode = 0;
pub const napi_tsfn_abort: napi_threadsafe_function_release_mode = 1;

pub type napi_threadsafe_function_call_mode = i32;

pub const napi_tsfn_nonblocking: napi_threadsafe_function_call_mode = 0;
pub const napi_tsfn_blocking: napi_threadsafe_function_call_mode = 1;

pub type napi_key_collection_mode = i32;

pub const napi_key_include_prototypes: napi_key_collection_mode = 0;
pub const napi_key_own_only: napi_key_collection_mode = 1;

pub type napi_key_filter = i32;

pub const napi_key_all_properties: napi_key_filter = 0;
pub const napi_key_writable: napi_key_filter = 1;
pub const napi_key_enumerable: napi_key_filter = 1 << 1;
pub const napi_key_configurable: napi_key_filter = 1 << 2;
pub const napi_key_skip_strings: napi_key_filter = 1 << 3;
pub const napi_key_skip_symbols: napi_key_filter = 1 << 4;

pub type napi_key_conversion = i32;

pub const napi_key_keep_numbers: napi_key_conversion = 0;
pub const napi_key_numbers_to_strings: napi_key_conversion = 1;

pub type napi_typedarray_type = i32;

pub const napi_int8_array: napi_typedarray_type = 0;
pub const napi_uint8_array: napi_typedarray_type = 1;
pub const napi_uint8_clamped_array: napi_typedarray_type = 2;
pub const napi_int16_array: napi_typedarray_type = 3;
pub const napi_uint16_array: napi_typedarray_type = 4;
pub const napi_int32_array: napi_typedarray_type = 5;
pub const napi_uint32_array: napi_typedarray_type = 6;
pub const napi_float32_array: napi_typedarray_type = 7;
pub const napi_float64_array: napi_typedarray_type = 8;
pub const napi_bigint64_array: napi_typedarray_type = 9;
pub const napi_biguint64_array: napi_typedarray_type = 10;
pub const napi_float16_array: napi_typedarray_type = 11;

#[repr(C)]
#[derive(Clone, Copy, PartialEq)]
pub struct napi_type_tag {
  pub lower: u64,
  pub upper: u64,
}

pub type napi_callback = unsafe extern "C" fn(
  env: napi_env,
  info: napi_callback_info,
) -> napi_value<'static>;

pub type napi_finalize = unsafe extern "C" fn(
  env: napi_env,
  data: *mut c_void,
  finalize_hint: *mut c_void,
);

pub type napi_async_execute_callback =
  unsafe extern "C" fn(env: napi_env, data: *mut c_void);

pub type napi_async_complete_callback =
  unsafe extern "C" fn(env: napi_env, status: napi_status, data: *mut c_void);

pub type napi_threadsafe_function_call_js = unsafe extern "C" fn(
  env: napi_env,
  js_callback: napi_value,
  context: *mut c_void,
  data: *mut c_void,
);

pub type napi_async_cleanup_hook = unsafe extern "C" fn(
  handle: napi_async_cleanup_hook_handle,
  data: *mut c_void,
);

pub type napi_cleanup_hook = unsafe extern "C" fn(data: *mut c_void);

pub type napi_property_attributes = i32;

pub const napi_default: napi_property_attributes = 0;
pub const napi_writable: napi_property_attributes = 1 << 0;
pub const napi_enumerable: napi_property_attributes = 1 << 1;
pub const napi_configurable: napi_property_attributes = 1 << 2;
pub const napi_static: napi_property_attributes = 1 << 10;
pub const napi_default_method: napi_property_attributes =
  napi_writable | napi_configurable;
pub const napi_default_jsproperty: napi_property_attributes =
  napi_enumerable | napi_configurable | napi_writable;

#[repr(C)]
#[derive(Copy, Clone, Debug)]
pub struct napi_property_descriptor<'a> {
  pub utf8name: *const c_char,
  pub name: napi_value<'a>,
  pub method: Option<napi_callback>,
  pub getter: Option<napi_callback>,
  pub setter: Option<napi_callback>,
  pub value: napi_value<'a>,
  pub attributes: napi_property_attributes,
  pub data: *mut c_void,
}

#[repr(C)]
#[derive(Debug)]
pub struct napi_extended_error_info {
  pub error_message: *const c_char,
  pub engine_reserved: *mut c_void,
  pub engine_error_code: i32,
  pub error_code: Cell<napi_status>,
}

#[repr(C)]
#[derive(Debug)]
pub struct napi_node_version {
  pub major: u32,
  pub minor: u32,
  pub patch: u32,
  pub release: *const c_char,
}

/// A pending NAPI finalizer callback to be called at environment shutdown.
/// This matches Node.js's behavior of tracking references with finalize
/// callbacks and calling them during `napi_env::DeleteMe()`.
pub struct PendingNapiFinalizer {
  /// Unique identity of this registration. Finalizers must be deregistered by
  /// id, never by `data`: several live registrations can share the same `data`
  /// pointer (addons routinely pass a null or repeated `native_object`), and
  /// removing an arbitrary entry with a matching `data` leaves the entry whose
  /// callback already ran behind, which then runs a second time at shutdown.
  ///
  /// `None` for entries in [`RefTracker::gc_ready`]: those were already
  /// deregistered by id when the GC handed them over, and are only waiting for
  /// a JS-safe point to run, so nothing can look them up again.
  pub id: Option<NapiFinalizerId>,
  pub env: napi_env,
  pub cb: napi_finalize,
  pub data: *mut c_void,
  pub hint: *mut c_void,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct NapiFinalizerId(u64);

/// Tracked finalizer callbacks that should be called at shutdown.
/// Matches Node.js `finalizing_reflist` / `reflist` behavior.
#[derive(Default)]
pub struct RefTracker {
  next_id: u64,
  pending: BTreeMap<NapiFinalizerId, PendingNapiFinalizer>,
  /// Finalizers whose objects have already been collected by the GC and are
  /// waiting to run at the next point where JavaScript execution is legal
  /// (see [`Env::defer_gc_finalizer`]). Kept separate from `pending` because
  /// these are already committed to run exactly once — they must not be
  /// confused with finalizers for objects that are still alive.
  gc_ready: Vec<PendingNapiFinalizer>,
  /// Whether an event-loop task has already been scheduled to drain
  /// `gc_ready`. Avoids scheduling one task per collected object when a single
  /// GC cycle reclaims many references at once.
  drain_requested: bool,
}

impl RefTracker {
  /// Removes and returns all finalizers still owed at environment teardown:
  /// GC-collected finalizers that never got a chance to drain, plus
  /// finalizers for objects that were never collected.
  pub fn take_pending(&mut self) -> Vec<PendingNapiFinalizer> {
    self.drain_requested = false;
    let mut all = std::mem::take(&mut self.gc_ready);
    all.extend(std::mem::take(&mut self.pending).into_values());
    all
  }

  /// Queues a GC-collected finalizer to run at the next JS-safe point,
  /// returning `true` if the caller should schedule a fresh drain task (i.e.
  /// no drain was already pending).
  fn defer(&mut self, finalizer: PendingNapiFinalizer) -> bool {
    self.gc_ready.push(finalizer);
    let need_schedule = !self.drain_requested;
    self.drain_requested = true;
    need_schedule
  }

  /// Removes and returns the GC-collected finalizers ready to run, clearing
  /// the "drain requested" flag so that finalizers queued from here on
  /// schedule a new drain task.
  fn take_gc_ready(&mut self) -> Vec<PendingNapiFinalizer> {
    self.drain_requested = false;
    std::mem::take(&mut self.gc_ready)
  }

  fn add(
    &mut self,
    env: napi_env,
    cb: napi_finalize,
    data: *mut c_void,
    hint: *mut c_void,
  ) -> NapiFinalizerId {
    let id = NapiFinalizerId(self.next_id);
    self.next_id += 1;
    self.pending.insert(
      id,
      PendingNapiFinalizer {
        id: Some(id),
        env,
        cb,
        data,
        hint,
      },
    );
    id
  }

  /// Removes the entry with `id`, returning `true` if it was still pending.
  /// The return value lets the GC weak callback and env teardown coordinate
  /// the "run once" contract: whichever path removes the entry first runs the
  /// finalizer, and the other observes `false` and skips it.
  #[must_use = "the return value decides whether the finalizer may still \
                be run"]
  fn remove(&mut self, id: NapiFinalizerId) -> bool {
    self.pending.remove(&id).is_some()
  }
}

pub struct NapiState {
  pub handle_key: Option<v8::Global<v8::Private>>,
  pub ref_tracker: Rc<RefCell<RefTracker>>,
  pub napi_wrap: Option<v8::Global<v8::Private>>,
  pub type_tag: Option<v8::Global<v8::Private>>,
}

#[repr(C)]
#[derive(Debug)]
pub struct InstanceData {
  pub data: *mut c_void,
  pub finalize_cb: Option<napi_finalize>,
  pub finalize_hint: *mut c_void,
}

#[repr(C)]
#[derive(Debug)]
/// Env that is shared between all contexts in same native module.
pub struct EnvShared {
  pub instance_data: Option<InstanceData>,
  pub napi_wrap: v8::Global<v8::Private>,
  pub type_tag: v8::Global<v8::Private>,
  pub finalize: Option<napi_finalize>,
  pub finalize_hint: *mut c_void,
  pub filename: String,
}

impl EnvShared {
  pub fn new(
    napi_wrap: v8::Global<v8::Private>,
    type_tag: v8::Global<v8::Private>,
    filename: String,
  ) -> Self {
    Self {
      instance_data: None,
      napi_wrap,
      type_tag,
      finalize: None,
      finalize_hint: std::ptr::null_mut(),
      filename,
    }
  }
}
#[repr(C)]
pub struct Env {
  context: NonNull<v8::Context>,
  pub isolate_ptr: v8::UnsafeRawIsolatePtr,
  pub open_handle_scopes: usize,
  pub open_callback_scopes: usize,
  pub shared: *mut EnvShared,
  cleanup_hooks: Vec<(napi_cleanup_hook, *mut c_void)>,
  ref_tracker: Rc<RefCell<RefTracker>>,
  pub last_error: napi_extended_error_info,
  pub last_exception: Option<v8::Global<v8::Value>>,
  pub global: v8::Global<v8::Object>,
  pub create_buffer: v8::Global<v8::Function>,
  pub report_error: v8::Global<v8::Function>,
  pub handle_key: v8::Global<v8::Private>,
  pub host: Option<crate::invocation::Shared>,
}

unsafe impl Send for Env {}
unsafe impl Sync for Env {}

impl Env {
  pub fn new(
    isolate_ptr: v8::UnsafeRawIsolatePtr,
    context: v8::Global<v8::Context>,
    global: v8::Global<v8::Object>,
    create_buffer: v8::Global<v8::Function>,
    report_error: v8::Global<v8::Function>,
    ref_tracker: Rc<RefCell<RefTracker>>,
    handle_key: v8::Global<v8::Private>,
    host: Option<crate::invocation::Shared>,
  ) -> Self {
    Self {
      isolate_ptr,
      context: context.into_raw(),
      global,
      create_buffer,
      report_error,
      handle_key,
      host,
      shared: std::ptr::null_mut(),
      open_handle_scopes: 0,
      open_callback_scopes: 0,
      cleanup_hooks: Vec::new(),
      ref_tracker,
      last_error: napi_extended_error_info {
        error_message: std::ptr::null(),
        engine_reserved: std::ptr::null_mut(),
        engine_error_code: 0,
        error_code: Cell::new(napi_ok),
      },
      last_exception: None,
    }
  }

  pub fn shared(&self) -> &EnvShared {
    unsafe { &*self.shared }
  }

  pub fn shared_mut(&mut self) -> &mut EnvShared {
    unsafe { &mut *self.shared }
  }

  #[inline]
  pub fn isolate(&mut self) -> &mut v8::Isolate {
    unsafe { v8::Isolate::ref_from_raw_isolate_ptr_mut_unchecked(&mut self.isolate_ptr) }
  }

  pub fn context<'s>(&'s self) -> v8::Local<'s, v8::Context> {
    unsafe { std::mem::transmute::<NonNull<v8::Context>, v8::Local<v8::Context>>(self.context) }
  }

  pub fn add_cleanup_hook(&mut self, hook: napi_cleanup_hook, data: *mut c_void) {
    self.cleanup_hooks.push((hook, data));
  }

  pub fn remove_cleanup_hook(&mut self, hook: napi_cleanup_hook, data: *mut c_void) {
    if let Some(index) = self.cleanup_hooks.iter().rposition(|&pair| std::ptr::fn_addr_eq(pair.0, hook) && pair.1 == data) {
      self.cleanup_hooks.remove(index);
    }
  }

  pub fn add_ref_finalizer(&self, env: napi_env, cb: napi_finalize, data: *mut c_void, hint: *mut c_void) -> NapiFinalizerId {
    self.ref_tracker.borrow_mut().add(env, cb, data, hint)
  }

  #[must_use]
  pub fn remove_ref_finalizer(&self, id: NapiFinalizerId) -> bool {
    self.ref_tracker.borrow_mut().remove(id)
  }

  /// A collected reference's finalizer is queued and never run: V8's weak callback forbids running JS, and
  /// katsudou has no safe point to drain at (deno drains from its event loop). Addons leak their native
  /// objects until the process exits. Known limitation.
  ///
  /// # Safety
  /// `env_ptr` must point to a live `Env`.
  pub unsafe fn defer_gc_finalizer(env_ptr: *mut Env, cb: napi_finalize, data: *mut c_void, hint: *mut c_void) {
    let env = unsafe { &*env_ptr };
    env.ref_tracker.borrow_mut().defer(PendingNapiFinalizer { id: None, env: env_ptr as napi_env, cb, data, hint });
  }
}

#[derive(Debug, thiserror::Error)]
pub enum NApiError {
  #[error("{source}\n  path: {}", path.display())]
  LibraryLoad { source: libloading::Error, path: PathBuf },
  #[error("Unable to find register Node-API module at {}", .0.display())]
  ModuleNotFound(PathBuf),
  #[error("Cannot load native addon at {}: legacy Node.js addon API (NODE_MODULE / nan) is not supported, only Node-API", .0.display())]
  UnsupportedLegacyAddon(PathBuf),
}

thread_local! {
  pub static MODULE_TO_REGISTER: RefCell<Option<*const NapiModule>> = const { RefCell::new(None) };
}

type napi_addon_register_func = unsafe extern "C" fn(env: napi_env, exports: napi_value) -> napi_value;
type napi_register_module_v1 = unsafe extern "C" fn(env: napi_env, exports: napi_value) -> napi_value;

#[repr(C)]
#[derive(Clone)]
pub struct NapiModule {
  pub nm_version: i32,
  pub nm_flags: u32,
  nm_filename: *const c_char,
  pub nm_register_func: napi_addon_register_func,
  nm_modname: *const c_char,
  nm_priv: *mut c_void,
  reserved: [*mut c_void; 4],
}

static NAPI_LOADED_MODULES: std::sync::LazyLock<std::sync::Mutex<HashMap<PathBuf, usize>>> =
  std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// dlopen `path` and run its Node-API init with a fresh Env; returns the module's exports.
pub fn open_addon<'scope>(
  scope: &mut v8::PinScope<'scope, '_>,
  isolate: &mut v8::Isolate,
  op_state: Rc<RefCell<OpState>>,
  path: &str,
  global: v8::Local<'scope, v8::Object>,
  create_buffer: v8::Local<'scope, v8::Function>,
  report_error: v8::Local<'scope, v8::Function>,
) -> Result<v8::Local<'scope, v8::Value>, NApiError> {
  let path = PathBuf::from(path);
  let (napi_wrap, type_tag, ref_tracker, handle_key) = {
    let mut state = op_state.borrow_mut();
    if state.try_borrow::<NapiState>().is_none() {
      state.put(NapiState { ref_tracker: Rc::new(RefCell::new(RefTracker::default())), napi_wrap: None, type_tag: None, handle_key: None });
    }
    let napi_state = state.borrow_mut::<NapiState>();
    let napi_wrap = napi_state
      .napi_wrap
      .get_or_insert_with(|| {
        let name = v8::String::new(scope, "napi_wrap").unwrap();
        let key = v8::Private::new(scope, Some(name));
        v8::Global::new(scope, key)
      })
      .clone();
    let type_tag = napi_state
      .type_tag
      .get_or_insert_with(|| {
        let name = v8::String::new(scope, "type_tag").unwrap();
        let key = v8::Private::new(scope, Some(name));
        v8::Global::new(scope, key)
      })
      .clone();
    let handle_key = napi_state
      .handle_key
      .get_or_insert_with(|| {
        let name = v8::String::new(scope, "katsudou_handle").unwrap();
        let key = v8::Private::new(scope, Some(name));
        v8::Global::new(scope, key)
      })
      .clone();
    (napi_wrap, type_tag, napi_state.ref_tracker.clone(), handle_key)
  };
  let env_shared = EnvShared::new(napi_wrap, type_tag, format!("file://{}\0", path.display()));
  let ctx = scope.get_current_context();
  let mut env = Env::new(
    unsafe { isolate.as_raw_isolate_ptr() },
    v8::Global::new(scope, ctx),
    v8::Global::new(scope, global),
    v8::Global::new(scope, create_buffer),
    v8::Global::new(scope, report_error),
    ref_tracker,
    handle_key,
    op_state.borrow().try_borrow::<crate::invocation::Shared>().cloned(),
  );
  env.shared = Box::into_raw(Box::new(env_shared));
  let env_ptr = Box::into_raw(Box::new(env)) as napi_env;

  let library = unsafe { Library::open(Some(path.as_path()), RTLD_LAZY) }
    .map_err(|source| NApiError::LibraryLoad { source, path: path.clone() })?;
  let maybe_module = MODULE_TO_REGISTER.with(|cell| cell.borrow_mut().take());
  let exports = v8::Object::new(scope);
  let maybe_exports = if let Some(module_to_register) = maybe_module {
    let nm = unsafe { &*module_to_register };
    if nm.nm_version != NAPI_MODULE_VERSION {
      return Err(NApiError::UnsupportedLegacyAddon(path));
    }
    NAPI_LOADED_MODULES.lock().unwrap().insert(path.clone(), module_to_register as usize);
    unsafe { (nm.nm_register_func)(env_ptr, exports.into()) }
  } else if let Some(module_to_register) = NAPI_LOADED_MODULES.lock().unwrap().get(&path).copied() {
    // dlopen of an already loaded library does not run its static constructor again.
    let nm = unsafe { &*(module_to_register as *const NapiModule) };
    unsafe { (nm.nm_register_func)(env_ptr, exports.into()) }
  } else {
    match unsafe { library.get::<napi_register_module_v1>(b"napi_register_module_v1") } {
      Ok(init) => unsafe { init(env_ptr, exports.into()) },
      _ => return Err(NApiError::ModuleNotFound(path)),
    }
  };
  let exports = maybe_exports.unwrap_or(exports.into());
  // Addons cannot be unloaded.
  std::mem::forget(library);
  Ok(exports)
}