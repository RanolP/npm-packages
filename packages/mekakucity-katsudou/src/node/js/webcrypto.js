// katsudou stand-in for deno's ext/crypto/00_crypto.js, which wraps cppgc classes katsudou does not ship.
// getRandomValues and randomUUID draw from the invocation seed. SubtleCrypto implements digest, HMAC and AES-GCM over Rust ops;
// every other algorithm and method throws by name.
(function () {
const { core } = __bootstrap;
const { op_node_fill_random, op_crypto_random_uuid_batch } = core.ops;

function notSupported(name) {
  return function () {
    throw new Error(name + " is not supported in katsudou: WebCrypto is not available");
  };
}

const {
  op_k_subtle_digest,
  op_k_subtle_hmac_sign,
  op_k_subtle_hmac_verify,
  op_k_subtle_aes_gcm,
} = core.ops;

// Algorithm names WebCrypto defines; those katsudou does not implement keep the stub error.
const KNOWN = {};
for (const n of ["SHA-1", "SHA-256", "SHA-384", "SHA-512", "HMAC", "AES-GCM", "AES-CTR", "AES-CBC", "AES-KW", "RSASSA-PKCS1-v1_5", "RSA-PSS", "RSA-OAEP", "ECDSA", "ECDH", "Ed25519", "X25519", "HKDF", "PBKDF2"]) {
  KNOWN[n.toLowerCase()] = n;
}
const SUPPORTED = {
  digest: ["SHA-1", "SHA-256", "SHA-384", "SHA-512"],
  importKey: ["HMAC", "AES-GCM"],
  sign: ["HMAC"],
  verify: ["HMAC"],
  encrypt: ["AES-GCM"],
  decrypt: ["AES-GCM"],
};
const HASHES = { "sha-1": "SHA-1", "sha-256": "SHA-256", "sha-384": "SHA-384", "sha-512": "SHA-512" };
const USAGES = ["encrypt", "decrypt", "sign", "verify", "deriveKey", "deriveBits", "wrapKey", "unwrapKey"];

const keyData = new WeakMap();
let constructing = false;

class CryptoKey {
  constructor() {
    throw new TypeError("Illegal constructor");
  }
  get type() {
    return internalKey(this).type;
  }
  get extractable() {
    return internalKey(this).extractable;
  }
  get algorithm() {
    return internalKey(this).publicAlgorithm;
  }
  get usages() {
    return internalKey(this).publicUsages;
  }
  get [Symbol.toStringTag]() {
    return "CryptoKey";
  }
}
function internalKey(key) {
  const data = keyData.get(key);
  if (data === undefined) throw new TypeError("Illegal invocation");
  return data;
}
function freezeDeep(value) {
  for (const inner of Object.values(value)) if (inner !== null && typeof inner === "object") freezeDeep(inner);
  return Object.freeze(value);
}
function makeKey(data) {
  // Callers only see frozen copies; checkKey, sign and verify keep reading the private data.
  data.publicAlgorithm = freezeDeep(structuredClone(data.algorithm));
  data.publicUsages = Object.freeze([...data.usages]);
  const key = Object.create(CryptoKey.prototype);
  keyData.set(key, data);
  return key;
}

function requireArgs(method, args, count) {
  if (args.length < count) {
    throw new TypeError("Failed to execute '" + method + "' on 'SubtleCrypto': " + count + " arguments required, but only " + args.length + " present.");
  }
}
function brand(self) {
  if (!(self instanceof SubtleCrypto)) throw new TypeError("Illegal invocation");
}
function copyBytes(value, method, index) {
  let view;
  if (ArrayBuffer.isView(value)) view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  else if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)) view = new Uint8Array(value);
  else throw new TypeError("Failed to execute '" + method + "' on 'SubtleCrypto': parameter " + index + " is not of type 'BufferSource'.");
  return view.slice();
}
function toArrayBuffer(bytes) {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
}
function nameOf(value, what) {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) {
    if (value.name === undefined) throw new TypeError("Failed to read the 'name' property: Member name is required (" + what + ")");
    return String(value.name);
  }
  throw new TypeError("Failed to normalize " + what + ": the value is not a string or an object");
}
// Returns the normalized dictionary: canonical name plus the members the caller passed.
function normalize(algorithm, method) {
  const name = nameOf(algorithm, "algorithm");
  const canonical = KNOWN[name.toLowerCase()];
  if (canonical === undefined) throw new DOMException("Unrecognized algorithm name", "NotSupportedError");
  if (!SUPPORTED[method].includes(canonical)) notSupported("crypto.subtle." + method)();
  return typeof algorithm === "object" ? Object.assign({}, algorithm, { name: canonical }) : { name: canonical };
}
function normalizeHash(hash) {
  if (hash === undefined) throw new TypeError("Failed to read the 'hash' property: Member hash is required");
  const canonical = HASHES[nameOf(hash, "hash").toLowerCase()];
  if (canonical === undefined) throw new DOMException("Unrecognized algorithm name", "NotSupportedError");
  return canonical;
}
function parseUsages(usages) {
  if (usages === null || typeof usages !== "object" || typeof usages[Symbol.iterator] !== "function") {
    throw new TypeError("Failed to execute 'importKey' on 'SubtleCrypto': parameter 5 is not a sequence.");
  }
  const seen = new Set();
  for (const usage of usages) {
    if (!USAGES.includes(usage)) throw new TypeError("Failed to execute 'importKey' on 'SubtleCrypto': The provided value '" + usage + "' is not a valid enum value of type KeyUsage.");
    seen.add(usage);
  }
  return USAGES.filter((usage) => seen.has(usage));
}
function checkKey(key, algorithm, usage) {
  const data = internalKey(key);
  if (data.algorithm.name !== algorithm.name) throw new DOMException("Key algorithm mismatch", "InvalidAccessError");
  if (!data.usages.includes(usage)) throw new DOMException("Key does not support the '" + usage + "' operation", "InvalidAccessError");
  return data;
}
function operationFailed() {
  return new DOMException("The operation failed for an operation-specific reason", "OperationError");
}

class SubtleCrypto {
  constructor() {
    throw new TypeError("Illegal constructor");
  }
  async digest(...args) {
    brand(this);
    requireArgs("digest", args, 2);
    const data = copyBytes(args[1], "digest", 2);
    const algorithm = normalize(args[0], "digest");
    return toArrayBuffer(op_k_subtle_digest(algorithm.name, data));
  }
  async importKey(...args) {
    brand(this);
    requireArgs("importKey", args, 5);
    const format = String(args[0]);
    if (!["raw", "pkcs8", "spki", "jwk"].includes(format)) {
      throw new TypeError("Failed to execute 'importKey' on 'SubtleCrypto': The provided value '" + format + "' is not a valid enum value of type KeyFormat.");
    }
    const algorithm = normalize(args[2], "importKey");
    if (format !== "raw") notSupported("crypto.subtle.importKey")();
    const bytes = copyBytes(args[1], "importKey", 2);
    const extractable = Boolean(args[3]);
    const usages = parseUsages(args[4] === undefined ? [] : args[4]);
    if (algorithm.name === "HMAC") {
      const hash = normalizeHash(algorithm.hash);
      if (usages.some((usage) => usage !== "sign" && usage !== "verify")) throw new DOMException("Invalid key usage", "SyntaxError");
      const bits = bytes.byteLength * 8;
      if (bits === 0) throw new DOMException("The key length is zero", "DataError");
      let length = bits;
      if (algorithm.length !== undefined) {
        length = Number(algorithm.length) >>> 0;
        if (length > bits || length <= bits - 8) throw new DOMException("Invalid key length", "DataError");
      }
      if (length % 8 !== 0) bytes[bytes.length - 1] &= 0xff << (8 - (length % 8));
      if (usages.length === 0) throw new DOMException("Usages cannot be empty when importing a secret key", "SyntaxError");
      return makeKey({ type: "secret", extractable, algorithm: { name: "HMAC", length, hash: { name: hash } }, usages, bytes });
    }
    if (usages.some((usage) => !["encrypt", "decrypt", "wrapKey", "unwrapKey"].includes(usage))) throw new DOMException("Invalid key usage", "SyntaxError");
    if (bytes.byteLength !== 16 && bytes.byteLength !== 24 && bytes.byteLength !== 32) throw new DOMException("Invalid AES key length", "DataError");
    if (usages.length === 0) throw new DOMException("Usages cannot be empty when importing a secret key", "SyntaxError");
    return makeKey({ type: "secret", extractable, algorithm: { name: "AES-GCM", length: bytes.byteLength * 8 }, usages, bytes });
  }
  async sign(...args) {
    brand(this);
    requireArgs("sign", args, 3);
    const data = copyBytes(args[2], "sign", 3);
    const algorithm = normalize(args[0], "sign");
    const key = checkKey(args[1], algorithm, "sign");
    return toArrayBuffer(op_k_subtle_hmac_sign(key.algorithm.hash.name, key.bytes, data));
  }
  async verify(...args) {
    brand(this);
    requireArgs("verify", args, 4);
    const signature = copyBytes(args[2], "verify", 3);
    const data = copyBytes(args[3], "verify", 4);
    const algorithm = normalize(args[0], "verify");
    const key = checkKey(args[1], algorithm, "verify");
    return op_k_subtle_hmac_verify(key.algorithm.hash.name, key.bytes, data, signature);
  }
  async encrypt(...args) {
    brand(this);
    requireArgs("encrypt", args, 3);
    return aesGcm(true, args);
  }
  async decrypt(...args) {
    brand(this);
    requireArgs("decrypt", args, 3);
    return aesGcm(false, args);
  }
}
function aesGcm(encrypt, args) {
  const method = encrypt ? "encrypt" : "decrypt";
  const data = copyBytes(args[2], method, 3);
  const algorithm = normalize(args[0], method);
  if (algorithm.iv === undefined) throw new TypeError("Failed to read the 'iv' property: Member iv is required");
  const iv = copyBytes(algorithm.iv, method, 1);
  const additionalData = algorithm.additionalData === undefined ? new Uint8Array(0) : copyBytes(algorithm.additionalData, method, 1);
  const tagLength = algorithm.tagLength === undefined ? 128 : Number(algorithm.tagLength) >>> 0;
  const key = checkKey(args[1], algorithm, method);
  if (![32, 64, 96, 104, 112, 120, 128].includes(tagLength)) throw operationFailed();
  if (tagLength !== 128) throw new DOMException("Only a 128-bit tagLength is supported in katsudou", "NotSupportedError");
  if (iv.byteLength !== 12 && iv.byteLength !== 16) {
    throw iv.byteLength === 0 ? operationFailed() : new DOMException("Initialization vector length not supported", "NotSupportedError");
  }
  let out;
  try {
    out = op_k_subtle_aes_gcm(encrypt, key.bytes, iv, additionalData, data);
  } catch {
    throw operationFailed();
  }
  return toArrayBuffer(out);
}
for (const method of ["deriveBits", "deriveKey", "exportKey", "wrapKey", "unwrapKey", "generateKey"]) {
  SubtleCrypto.prototype[method] = notSupported("crypto.subtle." + method);
}
const subtle = Object.create(SubtleCrypto.prototype);

class Crypto {
  constructor() {
    throw new TypeError("Illegal constructor");
  }
  get subtle() {
    return subtle;
  }
  getRandomValues(array) {
    if (!ArrayBuffer.isView(array) || array instanceof Float32Array || array instanceof Float64Array || array instanceof DataView) {
      throw new TypeError("The data argument must be an integer-type TypedArray");
    }
    if (array.byteLength > 65536) {
      throw new DOMException("The ArrayBufferView's byte length exceeds the number of bytes of entropy available via this API (65536)", "QuotaExceededError");
    }
    op_node_fill_random(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
    return array;
  }
  // One draw per call: a cache would carry one invocation's seeded UUIDs into the next, which a replay cannot reproduce.
  randomUUID() {
    return op_crypto_random_uuid_batch();
  }
}
const crypto = Object.create(Crypto.prototype);

return {
  Crypto,
  crypto,
  CryptoKey,
  SubtleCrypto,
  cryptoKeyExportNodeKeyMaterial: notSupported("KeyObject export"),
  importCryptoKeySync: notSupported("CryptoKey import"),
};
})();
