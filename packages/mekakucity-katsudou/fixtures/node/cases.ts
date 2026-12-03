// Shared by the actor bundle and by a plain node run: the outputs must be identical.
// Only erasable TypeScript syntax, so node 24 can run this file directly.
import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { format, inspect } from "node:util";
import { Console } from "node:console";
import { createHash, createHmac } from "node:crypto";
import { deflateSync, gunzipSync, gzipSync, inflateSync } from "node:zlib";
import { parse } from "csv-parse";
import { v4, v5 } from "uuid";

export async function builtins(): Promise<Record<string, unknown>> {
  const buffer = Buffer.from("h\xe9llo wor\xf6ld", "utf8");
  const emitter = new EventEmitter();
  const events: string[] = [];
  emitter.once("a", (x: number) => events.push("once" + x));
  emitter.on("a", (x: number) => events.push("on" + x));
  emitter.prependListener("a", (x: number) => events.push("first" + x));
  emitter.emit("a", 1);
  emitter.emit("a", 2);
  const chunks: string[] = [];
  await pipeline(
    Readable.from(["a", "b", "c"]),
    new Writable({
      objectMode: true,
      write(chunk: string, _encoding: string, done: () => void) {
        chunks.push(chunk.toUpperCase());
        done();
      },
    }),
  );
  return {
    hex: buffer.toString("hex"),
    base64: buffer.toString("base64"),
    base64url: buffer.toString("base64url"),
    length: buffer.length,
    concat: Buffer.concat([Buffer.from([1, 2]), Buffer.alloc(2, 7)]).toString("hex"),
    readUInt32BE: Buffer.from([1, 2, 3, 4]).readUInt32BE(0),
    compare: Buffer.compare(Buffer.from("a"), Buffer.from("b")),
    slice: buffer.subarray(1, 4).toString("latin1"),
    events,
    chunks,
    format: format("%s:%d:%i:%j:%s %% %o", "s", 42.5, 42.5, { a: 1 }, 7n, { deep: { er: [1, 2] } }),
    inspected: inspect({ a: [1, { b: new Map([[1, new Set([2])]]) }] }, { depth: 0 }),
    sha1: createHash("sha1").update("abc").digest("hex"),
    md5: createHash("md5").update("abc").digest("base64"),
    sha512: createHash("sha512").update("abc").digest("hex").slice(0, 32),
    hmac: createHmac("sha256", "key").update("data").digest("hex"),
  };
}

export async function ordering(): Promise<string[]> {
  const log: string[] = [];
  // Start from a microtask: the actor is invoked from a script turn, node's reference run from a
  // module's top-level await, and the two differ only in what happens before the first await.
  await null;
  await new Promise<void>((done) => {
    setTimeout(() => {
      log.push("timeout5");
      done();
    }, 5);
    setImmediate(() => log.push("immediate1"));
    setImmediate(() => {
      log.push("immediate2");
      process.nextTick(() => log.push("tick-in-immediate"));
      Promise.resolve().then(() => log.push("promise-in-immediate"));
    });
    process.nextTick(() => log.push("tick1"));
    Promise.resolve().then(() => log.push("promise1"));
    process.nextTick(() => {
      log.push("tick2");
      Promise.resolve().then(() => log.push("promise-in-tick"));
      process.nextTick(() => log.push("tick-in-tick"));
    });
    queueMicrotask(() => log.push("microtask"));
    log.push("sync");
  });
  return log;
}

export async function packages(): Promise<Record<string, unknown>> {
  const rows: unknown[] = [];
  const parser = parse({ columns: true, trim: true, skip_empty_lines: true, cast: true });
  await pipeline(
    Readable.from(["name,age,note\n", 'ann, 31,"hi, there"\n', "\nbob,4", "0,\"multi\nline\"\n"]),
    parser,
    new Writable({
      objectMode: true,
      write(row: unknown, _encoding: string, done: () => void) {
        rows.push(row);
        done();
      },
    }),
  );
  const random = Uint8Array.from({ length: 16 }, (_, index) => index * 7 + 1);
  const generated = v4();
  return {
    rows,
    v5: v5("hello.example.com", v5.DNS),
    v4WithRandom: v4({ random }),
    v4Shape: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(generated),
  };
}

class Point {
  x = 1;
  y = { z: [1, 2, 3] };
  get length(): number {
    return 3;
  }
}

function fixedError(message: string, options?: ErrorOptions): Error {
  // A real stack names this machine's paths, which differ between node and the actor; the rest of the
  // formatting (properties, cause, indentation) is what is under test.
  const error = new Error(message, options);
  error.stack = "Error: " + message + "\n    at fixture (file:///fixture.js:1:1)\n    at main (file:///fixture.js:2:2)";
  return error;
}

// Values whose rendering exercises node's inspect.js: nesting limits, collections, class instances, cycles, errors.
export function inspectionValues(): Record<string, unknown> {
  const circular: Record<string, unknown> = { name: "loop", list: [1] };
  circular.self = circular;
  (circular.list as unknown[]).push(circular);
  const failure = fixedError("boom", { cause: fixedError("inner") });
  Object.assign(failure, { code: "E_BOOM", detail: { retry: false } });
  const long = Array.from({ length: 30 }, (_, index) => index * 11);
  return {
    nested: { a: { b: { c: { d: 1 } } }, list: [1, "two", [3, [4, [5]]]], quote: "it's \"q\"", empty: {}, none: [] },
    map: new Map<unknown, unknown>([["k", { v: 1 }], [2, new Set([1])], [{ o: 1 }, "x"]]),
    set: new Set<unknown>([1, "a", { b: 2 }, [3]]),
    instance: new Point(),
    circular,
    error: failure,
    errorInObject: { failed: fixedError("nested") },
    longArray: long,
    longStrings: Array.from({ length: 8 }, (_, index) => "item number " + index),
    wide: { alpha: "a".repeat(30), beta: "b".repeat(30), gamma: "c".repeat(30) },
    scalars: [undefined, null, true, -0, 1.5, 12345678901234567890n, Symbol("s"), "str", NaN],
    date: new Date(0),
    regexp: /a+b/gi,
    fn: [function named() {}, () => {}, class Foo {}, class Bar extends Point {}, async function later() {}],
    symbolKeys: { [Symbol("k")]: 1, plain: 2, "needs quote": 3 },
    boxed: [new Number(3), new String("s"), new Boolean(false)],
    typed: [new Uint8Array([1, 2, 3]), new Float64Array(2), new ArrayBuffer(4)],
    nullProto: Object.assign(Object.create(null), { a: 1 }),
    getters: Object.defineProperty({}, "g", { get: () => 1, enumerable: true }),
    iterators: [new Map([[1, 2]]).entries(), new Set([5]).values(), [1][Symbol.iterator]()],
    weak: [new WeakMap(), new WeakSet()],
    promise: [Promise.resolve(42), new Promise(() => {})],
    proxy: new Proxy({ target: true }, {}),
    buffer: Buffer.from("hello"),
  };
}

export function inspection(): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {};
  let captured = "";
  const sink = new Writable({
    write(chunk: Buffer, _encoding: string, done: () => void) {
      captured += chunk.toString();
      done();
    },
  });
  const captureConsole = new Console({ stdout: sink, stderr: sink });
  for (const [name, value] of Object.entries(inspectionValues())) {
    captured = "";
    captureConsole.log(value);
    captureConsole.log("%o|%O|%s", value, value, value);
    result[name] = {
      inspect: inspect(value),
      shallow: inspect(value, { depth: 0, compact: false, sorted: true, breakLength: 40 }),
      hidden: inspect(value, { showHidden: true, depth: 1 }),
      proxied: inspect(value, { showProxy: true }),
      format: format("%o|%O|%j", value, value, name),
      console: captured,
    };
  }
  return result;
}

// Printed through the global console, whose stdout the e) test reads from the host process.
export function consoleLog(): null {
  console.log("<<<begin>>>");
  for (const value of Object.values(inspectionValues())) {
    console.log(value);
  }
  console.log("%o and %s", { n: 1 }, new Map([[1, 2]]));
  console.error("to stderr, not compared");
  console.log("<<<end>>>");
  return null;
}

// Deterministic zlib results; the hex literal was produced by node 24.22.1 deflateSync("katsudou zlib").
export async function zlibCase(): Promise<Record<string, unknown>> {
  const text = "katsudou zlib";
  const trip = gunzipSync(gzipSync(Buffer.from(text))).toString();
  const deflated = deflateSync(Buffer.from(text)).toString("hex");
  const inflated = inflateSync(Buffer.from("789ccb4e2c292e4dc92f55a8cac94c020025860542", "hex")).toString();
  const errors: Record<string, unknown> = {};
  for (const [name, data] of [["header", Buffer.from("not gzip data")], ["check", (() => { const g = gzipSync(Buffer.from("hello")); g[g.length - 5] ^= 0xff; return g; })()]] as const) {
    try {
      gunzipSync(data);
      errors[name] = "no error";
    } catch (e: any) {
      errors[name] = { code: e.code, errno: e.errno, message: e.message };
    }
  }
  return { trip, deflated, inflated, errors };
}

const hex = (buffer: ArrayBuffer): string => Buffer.from(buffer).toString("hex");
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const unhex = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "hex"));

export async function webcryptoCase(): Promise<Record<string, unknown>> {
  const subtle = globalThis.crypto.subtle;
  const digest = hex(await subtle.digest("SHA-256", bytes("abc")));
  const sha1 = hex(await subtle.digest("SHA-1", bytes("abc")));
  const sha512 = hex(await subtle.digest({ name: "sha-512" }, bytes("abc"))).slice(0, 32);
  // RFC 4231 test case 2.
  const hmacKey = await subtle.importKey("raw", bytes("Jefe"), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const message = bytes("what do ya want for nothing?");
  const mac = new Uint8Array(await subtle.sign("HMAC", hmacKey, message));
  const flipped = mac.slice();
  flipped[0] ^= 1;
  const hmac = {
    mac: hex(mac.buffer),
    verify: await subtle.verify("HMAC", hmacKey, mac, message),
    verifyFlipped: await subtle.verify("HMAC", hmacKey, flipped, message),
    shape: JSON.stringify([hmacKey.type, hmacKey.extractable, hmacKey.algorithm, hmacKey.usages]),
  };
  // NIST GCM spec test cases 2 and 4.
  const gcm: Record<string, unknown> = {};
  const vectors = {
    case2: { key: "00000000000000000000000000000000", iv: "000000000000000000000000", aad: "", plain: "00000000000000000000000000000000" },
    case4: {
      key: "feffe9928665731c6d6a8f9467308308",
      iv: "cafebabefacedbaddecaf888",
      aad: "feedfacedeadbeeffeedfacedeadbeefabaddad2",
      plain: "d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39",
    },
  };
  for (const [name, v] of Object.entries(vectors)) {
    const key = await subtle.importKey("raw", unhex(v.key), "AES-GCM", false, ["encrypt", "decrypt"]);
    const params = { name: "AES-GCM", iv: unhex(v.iv), additionalData: unhex(v.aad), tagLength: 128 };
    const sealed = new Uint8Array(await subtle.encrypt(params, key, unhex(v.plain)));
    const opened = hex(await subtle.decrypt(params, key, sealed));
    const tampered = sealed.slice();
    tampered[tampered.length - 1] ^= 1;
    let rejection = "none";
    try {
      await subtle.decrypt(params, key, tampered);
    } catch (e: any) {
      rejection = e.name;
    }
    gcm[name] = { ciphertext: hex(sealed.slice(0, -16).buffer), tag: hex(sealed.slice(-16).buffer), roundTrip: opened === v.plain, rejection };
  }
  // webhook v0 signature over a fixed secret, timestamp and body.
  const secret = "8f742231b10e8888abcd99yyyzzz85a5";
  const base = "v0:1531420618:token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&challenge=abc";
  const webhookKey = await subtle.importKey("raw", bytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify", "sign"]);
  const webhookSigned = hex(await subtle.sign("HMAC", webhookKey, bytes(base)));
  const webhook = {
    subtle: "v0=" + webhookSigned,
    node: "v0=" + createHmac("sha256", secret).update(base).digest("hex"),
    verifies: await subtle.verify("HMAC", webhookKey, unhex(webhookSigned), bytes(base)),
  };
  return { digest, sha1, sha512, hmac, gcm, webhook };
}
