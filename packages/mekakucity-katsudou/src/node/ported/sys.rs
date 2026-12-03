//! Katsudou-owned ops standing in for deno's os, random and process ops. Every value is fixed or
//! drawn from the invocation seed, so a replayed action sees what the first run saw.
use crate::invocation::with_rng;
use deno_core::{OpState, op2, v8};
use deno_error::JsErrorBox;
use rand_chacha::rand_core::RngCore;
use serde::Serialize;
use std::collections::HashMap;

/// Variables handed to the host with --env APP_ID=KEY=VALUE; empty unless the operator sets some.
#[derive(Default, Clone)]
pub struct NodeEnv(pub HashMap<String, String>);

#[op2]
#[string]
pub fn op_node_build_os() -> String {
  "linux".to_owned()
}

#[derive(Serialize)]
pub struct CpuTimes {
  user: u64,
  nice: u64,
  sys: u64,
  idle: u64,
  irq: u64,
}

#[derive(Serialize)]
pub struct CpuInfo {
  model: String,
  speed: u64,
  times: CpuTimes,
}

/// One fixed cpu: the real count would make an action's output depend on the host.
#[op2]
#[serde]
pub fn op_cpus() -> Vec<CpuInfo> {
  vec![CpuInfo { model: "katsudou".to_owned(), speed: 0, times: CpuTimes { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }]
}

#[op2]
#[string]
pub fn op_homedir() -> Option<String> {
  Some("/".to_owned())
}

#[op2(fast)]
pub fn op_geteuid() -> u32 {
  0
}

#[op2(fast)]
pub fn op_getegid() -> u32 {
  0
}

#[op2]
#[serde]
pub fn op_getgroups() -> Vec<u32> {
  vec![0]
}

/// 3 = file: stdio stand-ins read as plain files, never ttys or pipes.
#[op2(fast)]
pub fn op_node_guess_handle_type(_state: &mut OpState, _fd: u32) -> u32 {
  3
}

#[op2(fast)]
pub fn op_node_in_npm_package(_state: &mut OpState, #[string] _path: &str) -> bool {
  false
}

#[op2(fast)]
pub fn op_node_call_is_from_dependency(_state: &mut OpState, _scope: &mut v8::PinScope<'_, '_>) -> bool {
  false
}

#[op2(fast)]
pub fn op_node_new_async_id(state: &mut OpState) -> f64 {
  let next = state.try_take::<AsyncId>().map(|id| id.0).unwrap_or(0) + 1;
  state.put(AsyncId(next));
  next as f64
}

struct AsyncId(u64);

#[op2]
#[string]
pub fn op_get_env_no_permission_check(state: &mut OpState, #[string] key: &str) -> Option<String> {
  state.try_borrow::<NodeEnv>().and_then(|env| env.0.get(key).cloned())
}

#[op2(fast)]
pub fn op_node_fill_random(state: &mut OpState, #[buffer] buffer: &mut [u8]) {
  with_rng(state, |rng| rng.fill_bytes(buffer));
}

#[op2]
#[buffer]
pub fn op_node_fill_random_async(state: &mut OpState, #[smi] len: i32) -> Vec<u8> {
  let mut bytes = vec![0u8; len.max(0) as usize];
  with_rng(state, |rng| rng.fill_bytes(&mut bytes));
  bytes
}

#[op2(fast)]
#[number]
pub fn op_node_random_int(state: &mut OpState, #[number] min: i64, #[number] max: i64) -> Result<i64, JsErrorBox> {
  if max <= min {
    return Err(JsErrorBox::type_error("max must be greater than min"));
  }
  let range = (max - min) as u64;
  // Rejection sampling keeps the draw uniform for ranges that do not divide 2^64.
  let zone = u64::MAX - (u64::MAX % range);
  Ok(with_rng(state, |rng| loop {
    let candidate = rng.next_u64();
    if candidate < zone {
      break min + (candidate % range) as i64;
    }
  }))
}

const UUID_BATCH: usize = 1;

#[op2]
pub fn op_crypto_random_uuid_batch<'s>(
  state: &mut OpState,
  scope: &mut v8::PinScope<'s, '_>,
) -> Result<v8::Local<'s, v8::String>, JsErrorBox> {
  let mut out = String::with_capacity(36 * UUID_BATCH);
  for _ in 0..UUID_BATCH {
    let mut bytes = [0u8; 16];
    with_rng(state, |rng| rng.fill_bytes(&mut bytes));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = crate::journal::hex(&bytes);
    out.push_str(&format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32]));
  }
  v8::String::new(scope, &out).ok_or_else(|| JsErrorBox::generic("uuid string allocation failed"))
}

/// node:process registers the shared stream state for socket handles; katsudou has none, so this only accepts it.
#[op2(nofast)]
pub fn op_stream_base_register_state(_state: v8::Local<v8::Value>) {}

#[op2(fast)]
pub fn op_crypto_is_seeded() -> bool {
  // false keeps randomUUID on the batch op above, which draws from the invocation seed.
  false
}
