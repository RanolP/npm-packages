// Unprefixed names on purpose: packages such as OpenTelemetry import Node built-ins without `node:`.
import assert from "assert";
import { AsyncLocalStorage } from "async_hooks";
import { once } from "events";
import os from "os";
import path from "path";
import querystring from "querystring";
import { PassThrough, Readable, Transform, Writable } from "stream";
import { pipeline } from "stream/promises";
import { StringDecoder } from "string_decoder";
import { setTimeout as sleep } from "timers/promises";
import { fileURLToPath, pathToFileURL } from "url";
import util from "util";
import { expect, test } from "vitest";

test("stream pipes object and byte streams through transforms, with backpressure and errors", async () => {
  const upper = new Transform({
    transform(chunk, _encoding, callback) {
      callback(null, String(chunk).toUpperCase());
    },
  });
  const written: string[] = [];
  const sink = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      written.push(String(chunk));
      setTimeout(callback, 1);
    },
  });
  await pipeline(Readable.from(["a", "b", "c"]), upper, sink);
  expect(written).toEqual(["A", "B", "C"]);

  const through = new PassThrough();
  through.end(Buffer.from("días"));
  const chunks: Buffer[] = [];
  for await (const chunk of through) chunks.push(chunk);
  expect(Buffer.concat(chunks).toString()).toBe("días");

  const failing = new Readable({ read() { this.destroy(new Error("boom")); } });
  await expect(pipeline(failing, new PassThrough())).rejects.toThrow("boom");
});

test("string_decoder holds a character split across chunks", () => {
  const bytes = Buffer.from("✓");
  const decoder = new StringDecoder("utf8");
  expect(decoder.write(bytes.subarray(0, 1))).toBe("");
  expect(decoder.write(bytes.subarray(1))).toBe("✓");
  expect(new StringDecoder("utf16le").end(Buffer.from([0x61, 0x00]))).toBe("a");
});

test("events, async_hooks, timers and util behave as in Node", async () => {
  const emitter = new (await import("events")).EventEmitter();
  const fired = once(emitter, "ready");
  emitter.emit("ready", 1, 2);
  expect(await fired).toEqual([1, 2]);

  const storage = new AsyncLocalStorage<string>();
  expect(await storage.run("x", async () => { await sleep(1); return storage.getStore(); })).toBe("x");

  function Base(this: { kind: string }) { this.kind = "base"; }
  function Child(this: { kind: string }) { Base.call(this); }
  util.inherits(Child, Base);
  expect(Object.getPrototypeOf(Child.prototype)).toBe(Base.prototype);
  expect(util.isDeepStrictEqual({ a: [1] }, { a: [1] })).toBe(true);
});

test("path, url, querystring and os answer as Node does on POSIX", () => {
  expect(path.join("/a/b", "../c", "d.txt")).toBe("/a/c/d.txt");
  expect(path.relative("/a/b/c", "/a/d")).toBe("../../d");
  expect(path.parse("/x/y.tar.gz")).toEqual({ root: "/", dir: "/x", base: "y.tar.gz", ext: ".gz", name: "y.tar" });
  expect(path.posix.sep).toBe("/");
  expect(fileURLToPath("file:///a%20b/c")).toBe("/a b/c");
  expect(pathToFileURL("/a b/100%").href).toBe("file:///a%20b/100%25");
  expect(querystring.stringify({ q: "a b!", n: [1, 2], skip: undefined })).toBe("q=a%20b!&n=1&n=2&skip=");
  expect({ ...querystring.parse("a=1&a=2&b=x+y&c") }).toEqual({ a: ["1", "2"], b: "x y", c: "" });
  expect(os.EOL).toBe("\n");
  expect(typeof os.tmpdir()).toBe("string");
});

test("assert checks values and errors as Node does", async () => {
  assert.deepEqual({ a: 1 }, { a: "1" });
  expect(() => assert.deepStrictEqual({ a: 1 }, { a: "1" })).toThrow(assert.AssertionError);
  expect(() => assert.strict.equal(1, "1" as unknown as number)).toThrow(assert.AssertionError);
  assert.throws(() => { throw new TypeError("bad input"); }, TypeError);
  assert.throws(() => { throw new Error("bad input"); }, /bad/);
  assert.throws(() => { throw Object.assign(new Error("x"), { code: "E1" }); }, { code: "E1" });
  expect(() => assert.throws(() => {})).toThrow("Missing expected exception");
  await assert.rejects(Promise.reject(new Error("no")), /no/);
  expect(() => assert.ok(0, "zero")).toThrow("zero");
});
