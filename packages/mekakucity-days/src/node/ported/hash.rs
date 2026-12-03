// Ported from denoland/deno ext/node_crypto/digest.rs and lib.rs (hash ops) at commit 15e499e04b45 (MIT license, Copyright 2018-2026 the Deno authors).
// katsudou-owned copy: edited for module paths, error types and the invocation seed.

use deno_core::GarbageCollected;
use deno_core::op2;
use sha2::digest::DynDigest;
use sha2::{Digest, Sha224, Sha256, Sha384, Sha512};
use std::cell::RefCell;
use std::rc::Rc;

/// Algorithms an actor can hash with: katsudou does not carry the xof/sha3/blake families.
const HASHES: &[&str] = &["md5", "sha1", "sha224", "sha256", "sha384", "sha512"];

#[derive(Debug, thiserror::Error, deno_error::JsError)]
pub enum HashError {
  #[class(generic)]
  #[error("Output length mismatch for non-extendable algorithm")]
  OutputLengthMismatch,
  #[class(generic)]
  #[error("Digest method not supported: {0}")]
  DigestMethodUnsupported(String),
}

pub struct Hash {
  inner: Box<dyn DynDigest>,
}

impl Hash {
  fn new(algorithm: &str, output_length: Option<usize>) -> Result<Self, HashError> {
    let inner: Box<dyn DynDigest> = match algorithm.to_ascii_lowercase().as_str() {
      "md5" => Box::new(md5::Md5::new()),
      "sha1" => Box::new(sha1::Sha1::new()),
      "sha224" | "sha-224" => Box::new(Sha224::new()),
      "sha256" | "sha-256" => Box::new(Sha256::new()),
      "sha384" | "sha-384" => Box::new(Sha384::new()),
      "sha512" | "sha-512" => Box::new(Sha512::new()),
      other => return Err(HashError::DigestMethodUnsupported(other.to_string())),
    };
    if let Some(length) = output_length {
      if length != inner.output_size() {
        return Err(HashError::OutputLengthMismatch);
      }
    }
    Ok(Self { inner })
  }
}

pub struct Hasher {
  hash: Rc<RefCell<Option<Hash>>>,
  // Node caches the digest after finalisation so a second digest() in another encoding agrees.
  cached_digest: Rc<RefCell<Option<Box<[u8]>>>>,
}

// SAFETY: the struct holds no V8 handles, so there is nothing to trace.
unsafe impl GarbageCollected for Hasher {
  fn trace(&self, _visitor: &mut deno_core::v8::cppgc::Visitor) {}

  fn get_name(&self) -> &'static std::ffi::CStr {
    c"Hasher"
  }
}

// Makes the prototype reachable from JavaScript.
#[op2]
impl Hasher {
  #[constructor]
  #[cppgc]
  fn create(_: bool) -> Hasher {
    unreachable!()
  }
}

impl Hasher {
  fn new(algorithm: &str, output_length: Option<usize>) -> Result<Self, HashError> {
    Ok(Self {
      hash: Rc::new(RefCell::new(Some(Hash::new(algorithm, output_length)?))),
      cached_digest: Rc::new(RefCell::new(None)),
    })
  }

  fn update(&self, data: &[u8]) -> bool {
    match self.hash.borrow_mut().as_mut() {
      Some(hash) => {
        hash.inner.update(data);
        true
      }
      None => false,
    }
  }

  fn digest(&self) -> Option<Box<[u8]>> {
    if let Some(cached) = self.cached_digest.borrow().as_ref() {
      return Some(cached.clone());
    }
    let hash = self.hash.borrow_mut().take()?;
    let digest = hash.inner.finalize();
    *self.cached_digest.borrow_mut() = Some(digest.clone());
    Some(digest)
  }

  fn clone_inner(&self, output_length: Option<usize>) -> Result<Option<Hasher>, HashError> {
    let borrowed = self.hash.borrow();
    let Some(hash) = borrowed.as_ref() else { return Ok(None) };
    if let Some(length) = output_length {
      if length != hash.inner.output_size() {
        return Err(HashError::OutputLengthMismatch);
      }
    }
    Ok(Some(Hasher {
      hash: Rc::new(RefCell::new(Some(Hash { inner: hash.inner.box_clone() }))),
      cached_digest: Rc::new(RefCell::new(None)),
    }))
  }
}

#[op2]
#[cppgc]
pub fn op_node_create_hash(
  #[string] algorithm: &str,
  output_length: Option<u32>,
) -> Result<Hasher, HashError> {
  Hasher::new(algorithm, output_length.map(|l| l as usize))
}

#[op2]
pub fn op_node_get_hashes() -> Vec<&'static str> {
  HASHES.to_vec()
}

#[op2]
pub fn op_node_get_hash_size(#[string] algorithm: &str) -> Option<u8> {
  Hash::new(algorithm, None).ok().map(|hash| hash.inner.output_size() as u8)
}

#[op2(fast)]
pub fn op_node_hash_update(#[cppgc] hasher: &Hasher, #[buffer] data: &[u8]) -> bool {
  hasher.update(data)
}

#[op2(fast)]
pub fn op_node_hash_update_str(#[cppgc] hasher: &Hasher, #[string] data: &str) -> bool {
  hasher.update(data.as_bytes())
}

#[op2]
#[buffer]
pub fn op_node_hash_digest(#[cppgc] hasher: &Hasher) -> Option<Box<[u8]>> {
  hasher.digest()
}

#[op2]
#[string]
pub fn op_node_hash_digest_hex(#[cppgc] hasher: &Hasher) -> Option<String> {
  let digest = hasher.digest()?;
  Some(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[op2]
#[cppgc]
pub fn op_node_hash_clone(
  #[cppgc] hasher: &Hasher,
  output_length: Option<u32>,
) -> Result<Option<Hasher>, HashError> {
  hasher.clone_inner(output_length.map(|l| l as usize))
}

#[op2(fast)]
pub fn op_node_validate_oaep_hash(#[string] hash: &str) -> Result<(), HashError> {
  Hash::new(hash, None).map(|_| ())
}
