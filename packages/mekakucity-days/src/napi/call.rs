//! The external-op choke point: every JS -> native call made through a napi function is journaled.
//! Live: intent (op "napi_call", args hash) fsynced -> native runs -> "napi_result" fsynced -> JS sees the value.
//! Replay: a recorded result is returned without running native code; a call whose result was never recorded fails
//! "interrupted non-idempotent op". Values that cannot be structured-cloned (functions, napi-wrapped objects, class
//! instances) are recorded as handles; on replay they become dead stand-ins that fail when native code would need them.
use crate::invocation::{NativeStep, Shared};
use crate::napi::*;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering};

/// Native callbacks that actually ran (live), for /_debug/stats.
pub static NATIVE_RUNS: AtomicU64 = AtomicU64::new(0);

const MAX_DEPTH: u32 = 64;
const DEAD_REASON: &str = "native handle from replay used after resume";

pub(crate) fn handle_of<'s>(
  scope: &mut v8::PinScope<'s, '_>,
  key: &v8::Global<v8::Private>,
  object: v8::Local<'s, v8::Object>,
) -> Option<(bool, String)> {
  let key = v8::Local::new(scope, key);
  let value = object.get_private(scope, key)?;
  if !value.is_string() {
    return None;
  }
  let text = value.to_rust_string_lossy(scope);
  let (kind, id) = text.split_at(2);
  Some((kind == "d:", id.to_owned()))
}

pub(crate) fn mark<'s>(
  scope: &mut v8::PinScope<'s, '_>,
  key: &v8::Global<v8::Private>,
  object: v8::Local<'s, v8::Object>,
  dead: bool,
  id: &str,
) {
  let key = v8::Local::new(scope, key);
  let text = v8::String::new(scope, &format!("{}:{id}", if dead { "d" } else { "h" })).unwrap();
  object.set_private(scope, key, text.into());
}

fn is_plain(scope: &mut v8::PinScope, object: v8::Local<v8::Object>) -> bool {
  object.get_constructor_name().to_rust_string_lossy(scope) == "Object"
}

fn view_bytes(view: v8::Local<v8::ArrayBufferView>) -> Vec<u8> {
  let mut bytes = vec![0u8; view.byte_length()];
  view.copy_contents(&mut bytes);
  bytes
}

fn buffer_bytes(buffer: v8::Local<v8::ArrayBuffer>) -> Vec<u8> {
  match buffer.data() {
    Some(pointer) => unsafe { std::slice::from_raw_parts(pointer.as_ptr() as *const u8, buffer.byte_length()).to_vec() },
    None => Vec::new(),
  }
}

fn put_len(out: &mut Vec<u8>, tag: u8, bytes: &[u8]) {
  out.push(tag);
  out.extend((bytes.len() as u64).to_le_bytes());
  out.extend(bytes);
}

/// Deterministic bytes of a value, the same live and replayed. Handles hash by id.
pub(crate) fn hash_value<'s>(
  scope: &mut v8::PinScope<'s, '_>,
  key: &v8::Global<v8::Private>,
  value: v8::Local<'s, v8::Value>,
  out: &mut Vec<u8>,
  dead: &mut bool,
  depth: u32,
) {
  if value.is_undefined() {
    out.push(0);
  } else if value.is_null() {
    out.push(1);
  } else if value.is_true() {
    out.push(2);
  } else if value.is_false() {
    out.push(3);
  } else if value.is_number() {
    out.push(4);
    out.extend(value.number_value(scope).unwrap_or(f64::NAN).to_bits().to_le_bytes());
  } else if value.is_string() {
    put_len(out, 5, value.to_rust_string_lossy(scope).as_bytes());
  } else if value.is_big_int() {
    put_len(out, 6, value.to_rust_string_lossy(scope).as_bytes());
  } else if value.is_symbol() {
    out.push(7);
  } else if let Ok(object) = v8::Local::<v8::Object>::try_from(value) {
    if let Some((is_dead, id)) = handle_of(scope, key, object) {
      *dead |= is_dead;
      put_len(out, 8, id.as_bytes());
    } else if depth >= MAX_DEPTH {
      out.push(15);
    } else if let Ok(view) = v8::Local::<v8::ArrayBufferView>::try_from(value) {
      put_len(out, 9, object.get_constructor_name().to_rust_string_lossy(scope).as_bytes());
      put_len(out, 9, &view_bytes(view));
    } else if let Ok(buffer) = v8::Local::<v8::ArrayBuffer>::try_from(value) {
      put_len(out, 10, &buffer_bytes(buffer));
    } else if let Ok(date) = v8::Local::<v8::Date>::try_from(value) {
      out.push(11);
      out.extend(date.value_of().to_bits().to_le_bytes());
    } else if let Ok(array) = v8::Local::<v8::Array>::try_from(value) {
      out.push(12);
      out.extend((array.length() as u64).to_le_bytes());
      for index in 0..array.length() {
        if let Some(item) = array.get_index(scope, index) {
          hash_value(scope, key, item, out, dead, depth + 1);
        }
      }
    } else if value.is_function() {
      let function = v8::Local::<v8::Function>::try_from(value).unwrap();
      put_len(out, 14, function.get_name(scope).to_rust_string_lossy(scope).as_bytes());
    } else if is_plain(scope, object) {
      out.push(13);
      if let Some(names) = object.get_own_property_names(scope, Default::default()) {
        out.extend((names.length() as u64).to_le_bytes());
        for index in 0..names.length() {
          let Some(name) = names.get_index(scope, index) else { continue };
          put_len(out, 5, name.to_rust_string_lossy(scope).as_bytes());
          if let Some(item) = object.get(scope, name) {
            hash_value(scope, key, item, out, dead, depth + 1);
          }
        }
      }
    } else {
      put_len(out, 16, object.get_constructor_name().to_rust_string_lossy(scope).as_bytes());
    }
  } else {
    out.push(17);
  }
}

pub(crate) struct Encoder<'a> {
  pub blob: Vec<u8>,
  pub next_handle: u32,
  pub seq: u64,
  pub key: &'a v8::Global<v8::Private>,
}

fn f64_json(number: f64) -> Value {
  json!(format!("{:016x}", number.to_bits()))
}

impl Encoder<'_> {
  fn handle<'s>(&mut self, scope: &mut v8::PinScope<'s, '_>, object: v8::Local<'s, v8::Object>, kind: &str) -> Value {
    let id = match handle_of(scope, self.key, object) {
      Some((_, id)) => id,
      None => {
        let id = format!("{}.{}", self.seq, self.next_handle);
        self.next_handle += 1;
        mark(scope, self.key, object, false, &id);
        id
      }
    };
    json!(["h", id, kind])
  }

  pub(crate) fn encode<'s>(&mut self, scope: &mut v8::PinScope<'s, '_>, value: v8::Local<'s, v8::Value>, depth: u32) -> Value {
    if value.is_undefined() {
      json!(["u"])
    } else if value.is_null() {
      json!(["z"])
    } else if value.is_boolean() {
      json!(["b", value.is_true()])
    } else if value.is_number() {
      json!(["d", f64_json(value.number_value(scope).unwrap_or(f64::NAN))])
    } else if value.is_string() {
      json!(["s", value.to_rust_string_lossy(scope)])
    } else if value.is_big_int() {
      json!(["i", value.to_rust_string_lossy(scope)])
    } else if let Ok(object) = v8::Local::<v8::Object>::try_from(value) {
      if handle_of(scope, self.key, object).is_some() {
        return self.handle(scope, object, "object");
      }
      if depth >= MAX_DEPTH {
        return json!(["u"]);
      }
      if let Ok(view) = v8::Local::<v8::ArrayBufferView>::try_from(value) {
        let name = object.get_constructor_name().to_rust_string_lossy(scope);
        let bytes = view_bytes(view);
        let offset = self.blob.len();
        self.blob.extend(&bytes);
        json!(["v", name, offset, bytes.len()])
      } else if let Ok(buffer) = v8::Local::<v8::ArrayBuffer>::try_from(value) {
        let bytes = buffer_bytes(buffer);
        let offset = self.blob.len();
        self.blob.extend(&bytes);
        json!(["ab", offset, bytes.len()])
      } else if let Ok(date) = v8::Local::<v8::Date>::try_from(value) {
        json!(["date", f64_json(date.value_of())])
      } else if let Ok(array) = v8::Local::<v8::Array>::try_from(value) {
        let mut items = Vec::new();
        for index in 0..array.length() {
          let item = array.get_index(scope, index).unwrap_or_else(|| v8::undefined(scope).into());
          items.push(self.encode(scope, item, depth + 1));
        }
        json!(["a", items])
      } else if value.is_function() {
        self.handle(scope, object, "function")
      } else if value.is_native_error() {
        let name = object.get(scope, v8::String::new(scope, "name").unwrap().into()).map(|v| v.to_rust_string_lossy(scope));
        let message = object.get(scope, v8::String::new(scope, "message").unwrap().into()).map(|v| v.to_rust_string_lossy(scope));
        let code = object.get(scope, v8::String::new(scope, "code").unwrap().into()).filter(|v| v.is_string()).map(|v| v.to_rust_string_lossy(scope));
        json!(["err", name, message, code])
      } else if is_plain(scope, object) {
        let mut entries = Vec::new();
        if let Some(names) = object.get_own_property_names(scope, Default::default()) {
          for index in 0..names.length() {
            let Some(name) = names.get_index(scope, index) else { continue };
            let item = object.get(scope, name).unwrap_or_else(|| v8::undefined(scope).into());
            let name = name.to_rust_string_lossy(scope);
            entries.push(json!([name, self.encode(scope, item, depth + 1)]));
          }
        }
        json!(["o", entries])
      } else {
        self.handle(scope, object, "object")
      }
    } else {
      json!(["u"])
    }
  }
}

pub(crate) struct Decoder<'a> {
  pub blob: &'a [u8],
  pub key: &'a v8::Global<v8::Private>,
  pub create_buffer: &'a v8::Global<v8::Function>,
}

fn f64_of(value: &Value) -> f64 {
  value.as_str().and_then(|text| u64::from_str_radix(text, 16).ok()).map(f64::from_bits).unwrap_or(f64::NAN)
}

fn dead_function(scope: &mut v8::PinScope<'_, '_>, _args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
  let message = v8::String::new(scope, DEAD_REASON).unwrap();
  let error = v8::Exception::error(scope, message);
  scope.throw_exception(error);
}

impl Decoder<'_> {
  pub(crate) fn decode<'s>(&self, scope: &mut v8::PinScope<'s, '_>, value: &Value) -> v8::Local<'s, v8::Value> {
    let items = value.as_array().cloned().unwrap_or_default();
    let tag = items.first().and_then(Value::as_str).unwrap_or("u");
    match tag {
      "z" => v8::null(scope).into(),
      "b" => v8::Boolean::new(scope, items[1].as_bool().unwrap_or(false)).into(),
      "d" => v8::Number::new(scope, f64_of(&items[1])).into(),
      "s" => v8::String::new(scope, items[1].as_str().unwrap_or("")).unwrap().into(),
      "i" => {
        let text = v8::String::new(scope, items[1].as_str().unwrap_or("0")).unwrap();
        let global = scope.get_current_context().global(scope);
        let name = v8::String::new(scope, "BigInt").unwrap();
        let constructor = global.get(scope, name.into()).unwrap();
        let function = v8::Local::<v8::Function>::try_from(constructor).unwrap();
        let undefined = v8::undefined(scope);
        function.call(scope, undefined.into(), &[text.into()]).unwrap_or_else(|| v8::undefined(scope).into())
      }
      "date" => v8::Date::new(scope, f64_of(&items[1])).unwrap().into(),
      "a" => {
        let list = items[1].as_array().cloned().unwrap_or_default();
        let array = v8::Array::new(scope, list.len() as i32);
        for (index, item) in list.iter().enumerate() {
          let item = self.decode(scope, item);
          array.set_index(scope, index as u32, item);
        }
        array.into()
      }
      "o" => {
        let object = v8::Object::new(scope);
        for entry in items[1].as_array().cloned().unwrap_or_default() {
          let name = v8::String::new(scope, entry[0].as_str().unwrap_or("")).unwrap();
          let item = self.decode(scope, &entry[1]);
          object.set(scope, name.into(), item);
        }
        object.into()
      }
      "ab" => {
        let (offset, length) = (items[1].as_u64().unwrap_or(0) as usize, items[2].as_u64().unwrap_or(0) as usize);
        self.array_buffer(scope, offset, length).into()
      }
      "v" => {
        let name = items[1].as_str().unwrap_or("Uint8Array");
        let (offset, length) = (items[2].as_u64().unwrap_or(0) as usize, items[3].as_u64().unwrap_or(0) as usize);
        let buffer = self.array_buffer(scope, offset, length);
        self.view(scope, name, buffer, length)
      }
      "err" => {
        let message = v8::String::new(scope, items[2].as_str().unwrap_or("")).unwrap();
        let error = match items[1].as_str() {
          Some("TypeError") => v8::Exception::type_error(scope, message),
          Some("RangeError") => v8::Exception::range_error(scope, message),
          _ => v8::Exception::error(scope, message),
        };
        if let (Some(code), Ok(object)) = (items[3].as_str(), v8::Local::<v8::Object>::try_from(error)) {
          let key = v8::String::new(scope, "code").unwrap();
          let code = v8::String::new(scope, code).unwrap();
          object.set(scope, key.into(), code.into());
        }
        error
      }
      "h" => {
        let id = items[1].as_str().unwrap_or("0").to_owned();
        let object: v8::Local<v8::Object> = if items[2].as_str() == Some("function") {
          v8::Function::new(scope, dead_function).unwrap().into()
        } else {
          v8::Object::new(scope)
        };
        mark(scope, self.key, object, true, &id);
        object.into()
      }
      _ => v8::undefined(scope).into(),
    }
  }

  fn array_buffer<'s>(&self, scope: &mut v8::PinScope<'s, '_>, offset: usize, length: usize) -> v8::Local<'s, v8::ArrayBuffer> {
    let buffer = v8::ArrayBuffer::new(scope, length);
    if let Some(pointer) = buffer.data() {
      let bytes = self.blob.get(offset..offset + length).unwrap_or(&[]);
      unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), pointer.as_ptr() as *mut u8, bytes.len()) };
    }
    buffer
  }

  fn view<'s>(&self, scope: &mut v8::PinScope<'s, '_>, name: &str, buffer: v8::Local<'s, v8::ArrayBuffer>, byte_length: usize) -> v8::Local<'s, v8::Value> {
    let global = scope.get_current_context().global(scope);
    if name == "Buffer" {
      let function = v8::Local::new(scope, self.create_buffer);
      let undefined = v8::undefined(scope);
      let zero = v8::Number::new(scope, 0.0);
      let length = v8::Number::new(scope, byte_length as f64);
      if let Some(buffer) = function.call(scope, undefined.into(), &[buffer.into(), zero.into(), length.into()]) {
        return buffer;
      }
    }
    let key = v8::String::new(scope, name).unwrap();
    let constructor = global.get(scope, key.into()).and_then(|c| v8::Local::<v8::Function>::try_from(c).ok());
    let constructor = constructor.unwrap_or_else(|| {
      let key = v8::String::new(scope, "Uint8Array").unwrap();
      v8::Local::<v8::Function>::try_from(global.get(scope, key.into()).unwrap()).unwrap()
    });
    constructor.new_instance(scope, &[buffer.into()]).map(Into::into).unwrap_or_else(|| v8::undefined(scope).into())
  }
}

/// What the native callback did, as far as the journal cares.
pub(crate) enum Outcome<'s> {
  Value(v8::Local<'s, v8::Value>),
  Throw(v8::Local<'s, v8::Value>),
  Dead,
}

/// Runs `native` as one external op. `native` returns the value JS gets (Ok) or the exception it threw (Err).
pub(crate) fn journaled<'s>(
  scope: &mut v8::PinScope<'s, '_>,
  env: &mut Env,
  host: &Shared,
  name: &str,
  this: v8::Local<'s, v8::Value>,
  args: &[v8::Local<'s, v8::Value>],
  construct: bool,
  native: impl FnOnce(&mut v8::PinScope<'s, '_>) -> Result<v8::Local<'s, v8::Value>, v8::Local<'s, v8::Value>>,
) -> Result<v8::Local<'s, v8::Value>, v8::Local<'s, v8::Value>> {
  let key = env.handle_key.clone();
  let mut bytes = Vec::new();
  let mut dead = false;
  put_len(&mut bytes, 5, env.shared().filename.as_bytes());
  put_len(&mut bytes, 5, name.as_bytes());
  bytes.push(construct as u8);
  if !construct {
    hash_value(scope, &key, this, &mut bytes, &mut dead, 0);
  }
  for arg in args {
    hash_value(scope, &key, *arg, &mut bytes, &mut dead, 0);
  }
  let hash = crate::journal::hash_parts(&[&bytes]);
  let fail = |scope: &mut v8::PinScope<'s, '_>, message: String| {
    let text = v8::String::new(scope, &message).unwrap();
    v8::Exception::error(scope, text)
  };
  let step = match crate::invocation::native_begin(host, name, hash, dead) {
    Ok(step) => step,
    Err(message) => return Err(fail(scope, message)),
  };
  let decoder_blob;
  match step {
    NativeStep::Replayed { result, blob } => {
      decoder_blob = blob;
      let decoder = Decoder { blob: &decoder_blob, key: &key, create_buffer: &env.create_buffer };
      let parsed: Value = serde_json::from_str(&result).unwrap_or(Value::Null);
      if let Some(thrown) = parsed.get("throw") {
        return Err(decoder.decode(scope, thrown));
      }
      let value = decoder.decode(scope, &parsed["value"]);
      if construct {
        // The V8-created `this` stays the result; it is a dead stand-in carrying the recorded handle id.
        if let (Some(id), Ok(object)) = (parsed["this"].as_str(), v8::Local::<v8::Object>::try_from(this)) {
          mark(scope, &key, object, true, id);
        }
        return Ok(this);
      }
      Ok(value)
    }
    NativeStep::Live { intent } => {
      crate::invocation::native_enter(host);
      NATIVE_RUNS.fetch_add(1, Ordering::SeqCst);
      let outcome = native(scope);
      crate::invocation::native_leave(host);
      let mut encoder = Encoder { blob: Vec::new(), next_handle: 0, seq: intent, key: &key };
      let (record, returned) = match outcome {
        Ok(value) => {
          let encoded = if construct {
            // A constructed object is the handle itself.
            let object = v8::Local::<v8::Object>::try_from(this).unwrap();
            let id = intent.to_string();
            mark(scope, &key, object, false, &id);
            json!({ "this": id, "value": ["u"] })
          } else {
            json!({ "value": encoder.encode(scope, value, 0) })
          };
          (encoded, Ok(if construct { this } else { value }))
        }
        Err(exception) => (json!({ "throw": encoder.encode(scope, exception, 0) }), Err(exception)),
      };
      if let Err(message) = crate::invocation::native_end(host, intent, record.to_string(), encoder.blob) {
        return Err(fail(scope, message));
      }
      returned
    }
  }
}