// katsudou-owned ops behind crypto.subtle (src/node/js/webcrypto.js): digest, HMAC and AES-GCM over plain byte slices.
// Argument normalization and usage checks live in the JS; these ops only compute.

use aes_gcm::aead::consts::{U12, U16};
use aes_gcm::aead::generic_array::GenericArray;
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::aes::{Aes128, Aes192, Aes256};
use aes_gcm::AesGcm;
use deno_core::op2;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256, Sha384, Sha512};

#[derive(Debug, thiserror::Error, deno_error::JsError)]
pub enum SubtleError {
  #[class(generic)]
  #[error("unsupported algorithm {0}")]
  Algorithm(String),
  #[class(generic)]
  #[error("invalid key or iv length")]
  Length,
  #[class(generic)]
  #[error("the operation failed")]
  Operation,
}

fn digest_with(algorithm: &str, data: &[u8]) -> Result<Vec<u8>, SubtleError> {
  Ok(match algorithm {
    "SHA-1" => sha1::Sha1::digest(data).to_vec(),
    "SHA-256" => Sha256::digest(data).to_vec(),
    "SHA-384" => Sha384::digest(data).to_vec(),
    "SHA-512" => Sha512::digest(data).to_vec(),
    other => return Err(SubtleError::Algorithm(other.to_string())),
  })
}

fn hmac_mac(algorithm: &str, key: &[u8], data: &[u8]) -> Result<Vec<u8>, SubtleError> {
  macro_rules! run {
    ($hash:ty) => {{
      let mut mac = <Hmac<$hash> as Mac>::new_from_slice(key).map_err(|_| SubtleError::Length)?;
      mac.update(data);
      mac.finalize().into_bytes().to_vec()
    }};
  }
  Ok(match algorithm {
    "SHA-1" => run!(sha1::Sha1),
    "SHA-256" => run!(Sha256),
    "SHA-384" => run!(Sha384),
    "SHA-512" => run!(Sha512),
    other => return Err(SubtleError::Algorithm(other.to_string())),
  })
}

#[op2]
#[buffer]
pub fn op_k_subtle_digest(#[string] algorithm: &str, #[buffer] data: &[u8]) -> Result<Vec<u8>, SubtleError> {
  digest_with(algorithm, data)
}

#[op2]
#[buffer]
pub fn op_k_subtle_hmac_sign(#[string] hash: &str, #[buffer] key: &[u8], #[buffer] data: &[u8]) -> Result<Vec<u8>, SubtleError> {
  hmac_mac(hash, key, data)
}

/// Constant-time comparison of the recomputed MAC against the caller's signature.
#[op2(fast)]
pub fn op_k_subtle_hmac_verify(#[string] hash: &str, #[buffer] key: &[u8], #[buffer] data: &[u8], #[buffer] signature: &[u8]) -> Result<bool, SubtleError> {
  macro_rules! check {
    ($hash:ty) => {{
      let mut mac = <Hmac<$hash> as Mac>::new_from_slice(key).map_err(|_| SubtleError::Length)?;
      mac.update(data);
      mac.verify_slice(signature).is_ok()
    }};
  }
  Ok(match hash {
    "SHA-1" => check!(sha1::Sha1),
    "SHA-256" => check!(Sha256),
    "SHA-384" => check!(Sha384),
    "SHA-512" => check!(Sha512),
    other => return Err(SubtleError::Algorithm(other.to_string())),
  })
}

/// AES-GCM with a 128-bit tag appended to the ciphertext, as WebCrypto lays it out.
#[op2]
#[buffer]
pub fn op_k_subtle_aes_gcm(encrypt: bool, #[buffer] key: &[u8], #[buffer] iv: &[u8], #[buffer] additional_data: &[u8], #[buffer] data: &[u8]) -> Result<Vec<u8>, SubtleError> {
  macro_rules! run {
    ($aes:ty, $nonce:ty) => {{
      let cipher = AesGcm::<$aes, $nonce>::new_from_slice(key).map_err(|_| SubtleError::Length)?;
      let nonce = GenericArray::<u8, $nonce>::from_slice(iv);
      let payload = Payload { msg: data, aad: additional_data };
      if encrypt { cipher.encrypt(nonce, payload) } else { cipher.decrypt(nonce, payload) }.map_err(|_| SubtleError::Operation)
    }};
  }
  match (key.len(), iv.len()) {
    (16, 12) => run!(Aes128, U12),
    (24, 12) => run!(Aes192, U12),
    (32, 12) => run!(Aes256, U12),
    (16, 16) => run!(Aes128, U16),
    (24, 16) => run!(Aes192, U16),
    (32, 16) => run!(Aes256, U16),
    _ => Err(SubtleError::Length),
  }
}
