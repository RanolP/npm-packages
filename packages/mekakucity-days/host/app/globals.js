// The globals and built-in modules every isolate, app and actor alike, gets: deno's web APIs, plus the parts of Node and
// `cloudflare:workers` that app bundles import. build.rs runs this into the app snapshot, so it must not start
// timers or read the clock; `__daysApp.boot` does that once the isolate runs.
// Anything printed goes to stderr: stdout carries the protocol with the controller.
(function () {
  "use strict";
  const { core } = globalThis.__bootstrap;
  const load = (name) => core.loadExtScript(name);
  const define = (name, value) =>
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });
  const defineAll = (module, names) => {
    for (const name of names) define(name, module[name]);
  };

  defineAll(load("ext:deno_web/00_url.js"), ["URL", "URLSearchParams"]);
  defineAll(load("ext:deno_web/01_urlpattern.js"), ["URLPattern"]);
  defineAll(load("ext:deno_web/01_dom_exception.js"), ["DOMException"]);
  const event = load("ext:deno_web/02_event.js");
  defineAll(event, ["Event", "EventTarget", "CustomEvent", "ErrorEvent", "MessageEvent", "CloseEvent", "ProgressEvent", "PromiseRejectionEvent"]);
  event.saveGlobalThisReference(globalThis);
  defineAll(load("ext:deno_web/02_structured_clone.js"), ["structuredClone"]);
  const timers = load("ext:deno_web/02_timers.js");
  defineAll(timers, ["setTimeout", "setInterval", "clearTimeout", "clearInterval"]);
  defineAll(load("ext:deno_web/03_abort_signal.js"), ["AbortController", "AbortSignal"]);
  defineAll(load("ext:deno_web/05_base64.js"), ["atob", "btoa"]);
  defineAll(load("ext:deno_web/06_streams.js"), [
    "ReadableStream", "ReadableStreamDefaultReader", "ReadableStreamBYOBReader", "ReadableByteStreamController",
    "ReadableStreamDefaultController", "WritableStream", "WritableStreamDefaultWriter",
    "WritableStreamDefaultController", "TransformStream", "TransformStreamDefaultController",
    "ByteLengthQueuingStrategy", "CountQueuingStrategy",
  ]);
  const encoding = load("ext:deno_web/08_text_encoding.js");
  defineAll(encoding, ["TextEncoder", "TextDecoder", "TextEncoderStream", "TextDecoderStream"]);
  defineAll(load("ext:deno_web/09_file.js"), ["Blob", "File"]);
  defineAll(load("ext:deno_web/14_compression.js"), ["CompressionStream", "DecompressionStream"]);
  const performance = load("ext:deno_web/15_performance.js");
  defineAll(performance, ["performance", "Performance", "PerformanceEntry", "PerformanceMark", "PerformanceMeasure"]);
  // Spans and logs, in the columns of celld's `v0-unstable` telemetry Parquet. `__daysApp.boot`
  // turns them on when days runs with `--telemetry`. The current span follows the async context: a request's
  // handler, the fetch calls it makes and the actor actions it calls each run inside their own.
  let tracing = false;
  // Made on first use: build.rs snapshots this file.
  let contextVariable;
  const traceContext = {
    get: () => (contextVariable ??= new core.AsyncVariable()).get(),
    enter: (value) => (contextVariable ??= new core.AsyncVariable()).enter(value),
  };
  const hexOf = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const newId = (bytes) => hexOf(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));
  const nowUs = () => Math.round((globalThis.performance.timeOrigin + globalThis.performance.now()) * 1000);
  const emit = (record) => core.ops.op_telemetry(JSON.stringify(record));
  const trace = {
    get enabled() {
      return tracing;
    },
    now: nowUs,
    current: () => traceContext.get(),
    run: (context, callback, ...args) => {
      const previous = traceContext.enter(context);
      try {
        return callback(...args);
      } finally {
        core.setAsyncContext(previous);
      }
    },
    /**
     * A span under `parent`, the current span by default, or `null` without telemetry. `end` records it, with the
     * columns it gives over those `fields` gave. A `parent` with `remote` came in over `traceparent`.
     */
    start: (name, kind, fields = {}, parent = traceContext.get()) => {
      if (!tracing) return null;
      const traceId = parent?.traceId ?? newId(16);
      const spanId = newId(8);
      const start = nowUs();
      return {
        traceId,
        spanId,
        end: (result = {}) =>
          emit({
            signal: "traces",
            trace_id: traceId,
            span_id: spanId,
            parent_span_id: parent?.spanId ?? null,
            parent_remote: parent?.remote === true,
            name,
            kind,
            start_unix_us: start,
            duration_us: nowUs() - start,
            ok: true,
            error: null,
            cell: null,
            queue_wait_us: null,
            url: null,
            http_status: null,
            ...fields,
            ...result,
          }),
      };
    },
  };
  // A `traceparent` header (W3C trace context) as a remote parent span.
  const remoteParent = (value) => {
    const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(value?.trim() ?? "");
    return match && !/^0+$/.test(match[1]) && !/^0+$/.test(match[2])
      ? { traceId: match[1], spanId: match[2], remote: true }
      : undefined;
  };
  // A log line, under the current span. celld prefixes warnings and errors with their level, and cuts at 8 KiB.
  const LOG_LIMIT = 8 * 1024;
  const log = (message, level) => {
    const text = message.endsWith("\n") ? message.slice(0, -1) : message;
    if (text.trim() === "") return;
    const prefix = level >= 3 ? "ERROR " : level === 2 ? "WARN " : "";
    const context = traceContext.get();
    emit({
      signal: "logs",
      trace_id: context?.traceId ?? null,
      span_id: context?.spanId ?? null,
      time_unix_us: nowUs(),
      body: (prefix + text).slice(0, LOG_LIMIT),
    });
  };

  const consoleModule = load("ext:deno_web/01_console.js");
  define("console", new consoleModule.Console((message, level) => {
    core.print(message, true);
    if (tracing) log(message, level);
  }));
  const cryptoModule = load("ext:deno_crypto/00_crypto.js");
  defineAll(cryptoModule, ["Crypto", "CryptoKey", "SubtleCrypto"]);
  Object.defineProperty(globalThis, "crypto", {
    get: () => cryptoModule.crypto,
    configurable: true,
    enumerable: false,
  });
  defineAll(load("ext:deno_fetch/20_headers.js"), ["Headers"]);
  defineAll(load("ext:deno_fetch/21_formdata.js"), ["FormData"]);
  defineAll(load("ext:deno_fetch/23_request.js"), ["Request"]);
  defineAll(load("ext:deno_fetch/23_response.js"), ["Response"]);
  // A ReadableStream over the body resource `rid`, read one chunk per pull. Cancelling it, or aborting `signal`,
  // closes the resource, which drops the connection the body comes from.
  const bodyStream = (rid, signal) => {
    const close = () => core.tryClose(rid);
    signal.addEventListener("abort", close, { once: true });
    return new ReadableStream({
      async pull(controller) {
        try {
          const chunk = await core.ops.op_app_body_read(rid);
          if (chunk === null) {
            close();
            controller.close();
          } else {
            controller.enqueue(chunk);
          }
        } catch (error) {
          close();
          controller.error(signal.aborted ? signal.reason : error);
        }
      },
      cancel: close,
    }, { highWaterMark: 0 });
  };

  // The host sends the request. The response body streams in as the host receives it; aborting the signal,
  // or cancelling the body, drops the host's connection.
  const nullBodyStatus = new Set([101, 103, 204, 205, 304]);
  define("fetch", async (input, init) => {
    const request = new Request(input, init);
    const { signal } = request;
    signal.throwIfAborted();
    const body = request.body === null ? null : new Uint8Array(await request.arrayBuffer());
    signal.throwIfAborted();
    const cancel = core.ops.op_app_fetch_cancel_handle();
    const giveUp = () => core.tryClose(cancel);
    signal.addEventListener("abort", giveUp, { once: true });
    // A client span until the response head arrives. The request carries it as `traceparent`, unless the app set one.
    const span = trace.start(`${request.method} ${new URL(request.url).host}`, 3, { url: request.url });
    const headers = [...request.headers];
    if (span && !request.headers.has("traceparent")) headers.push(["traceparent", `00-${span.traceId}-${span.spanId}-01`]);
    let head;
    try {
      head = await core.ops.op_app_fetch({ method: request.method, url: request.url, headers, body }, cancel);
      span?.end({ http_status: head.status, ok: head.status < 500 });
    } catch (error) {
      const failure = signal.aborted ? signal.reason : error;
      span?.end({ ok: false, error: String(failure?.message ?? failure) });
      throw failure;
    } finally {
      signal.removeEventListener("abort", giveUp);
      core.tryClose(cancel);
    }
    const empty = nullBodyStatus.has(head.status) || request.method === "HEAD";
    if (empty) core.tryClose(head.body);
    const stream = empty ? null : bodyStream(head.body, signal);
    const response = new Response(stream, { status: head.status, statusText: head.statusText, headers: head.headers });
    Object.defineProperty(response, "url", { value: head.url, enumerable: true });
    return response;
  });
  define("self", globalThis);

  // node:buffer, for the encodings apps use.
  const utf8 = new encoding.TextEncoder();
  const utf8Decoder = new encoding.TextDecoder();
  const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const toBase64 = (bytes) => {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  };
  const fromBase64 = (text) => {
    const normal = text.replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/]/g, "");
    const binary = atob(normal.padEnd(Math.ceil(normal.length / 4) * 4, "="));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  };
  class Buffer extends Uint8Array {
    static from(value, encodingOrOffset, length) {
      if (typeof value === "string") {
        const name = (encodingOrOffset ?? "utf8").toLowerCase();
        if (name === "hex") return new Buffer(Uint8Array.from(value.match(/../g) ?? [], (pair) => parseInt(pair, 16)));
        if (name === "base64" || name === "base64url") return new Buffer(fromBase64(value));
        if (name === "latin1" || name === "binary") return new Buffer(Uint8Array.from(value, (char) => char.charCodeAt(0) & 0xff));
        return new Buffer(utf8.encode(value));
      }
      if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) {
        return new Buffer(value, encodingOrOffset ?? 0, length ?? value.byteLength - (encodingOrOffset ?? 0));
      }
      return new Buffer(value);
    }
    static alloc(size, fill = 0) {
      return new Buffer(size).fill(typeof fill === "number" ? fill : 0);
    }
    static allocUnsafe(size) {
      return new Buffer(size);
    }
    static isBuffer(value) {
      return value instanceof Buffer;
    }
    static byteLength(value, encoding) {
      return typeof value === "string" ? Buffer.from(value, encoding).length : value.byteLength;
    }
    static concat(list, total) {
      const out = Buffer.alloc(total ?? list.reduce((sum, item) => sum + item.length, 0));
      let offset = 0;
      for (const item of list) {
        out.set(item.subarray(0, out.length - offset), offset);
        offset += item.length;
        if (offset >= out.length) break;
      }
      return out;
    }
    toString(name = "utf8", start = 0, end = this.length) {
      const bytes = this.subarray(start, end);
      switch (name.toLowerCase()) {
        case "hex":
          return hex(bytes);
        case "base64":
          return toBase64(bytes);
        case "base64url":
          return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        case "latin1":
        case "binary":
          return Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
        default:
          return utf8Decoder.decode(bytes);
      }
    }
    equals(other) {
      return this.length === other.length && this.every((byte, i) => byte === other[i]);
    }
    toJSON() {
      return { type: "Buffer", data: Array.from(this) };
    }
  }
  // readUInt32BE, writeInt16LE and the rest, through a DataView over the same bytes.
  const integers = { Int8: 1, UInt8: 1, Int16: 2, UInt16: 2, Int32: 4, UInt32: 4, BigInt64: 8, BigUInt64: 8 };
  for (const [kind, size] of Object.entries(integers)) {
    const view = kind.replace("UInt", "Uint");
    for (const [suffix, little] of size === 1 ? [["", false]] : [["BE", false], ["LE", true]]) {
      Buffer.prototype[`read${kind}${suffix}`] = function (offset = 0) {
        return new DataView(this.buffer, this.byteOffset, this.byteLength)[`get${view}`](offset, little);
      };
      Buffer.prototype[`write${kind}${suffix}`] = function (value, offset = 0) {
        new DataView(this.buffer, this.byteOffset, this.byteLength)[`set${view}`](offset, value, little);
        return offset + size;
      };
    }
  }
  define("Buffer", Buffer);

  // node:process. `__daysApp.boot` fills `env`.
  const process = {
    env: {},
    argv: [],
    argv0: "days",
    versions: {},
    platform: "linux",
    cwd: () => "/",
    nextTick: (callback, ...args) => queueMicrotask(() => callback(...args)),
    emitWarning: (warning) => console.warn(warning),
  };
  define("process", process);

  // node:async_hooks, on V8's continuation-preserved data like deno's.
  class AsyncLocalStorage {
    #variable = new core.AsyncVariable();
    getStore() {
      return this.#variable.get();
    }
    run(store, callback, ...args) {
      const previous = this.#variable.enter(store);
      try {
        return callback(...args);
      } finally {
        core.setAsyncContext(previous);
      }
    }
    exit(callback, ...args) {
      return this.run(undefined, callback, ...args);
    }
    enterWith(store) {
      this.#variable.enter(store);
    }
    disable() {}
    static bind(callback) {
      return AsyncLocalStorage.snapshot().bind(undefined, callback);
    }
    static snapshot() {
      const context = core.getAsyncContext();
      return (callback, ...args) => {
        const previous = core.getAsyncContext();
        core.setAsyncContext(context);
        try {
          return callback(...args);
        } finally {
          core.setAsyncContext(previous);
        }
      };
    }
  }
  const asyncHooks = {
    AsyncLocalStorage,
    createHook: () => ({ enable() { return this; }, disable() { return this; } }),
    executionAsyncId: () => 0,
    triggerAsyncId: () => 0,
  };

  // node:events
  class EventEmitter {
    #listeners = new Map();
    on(name, listener) {
      const list = this.#listeners.get(name) ?? [];
      this.#listeners.set(name, [...list, listener]);
      return this;
    }
    once(name, listener) {
      const once = (...args) => {
        this.off(name, once);
        return listener.apply(this, args);
      };
      once.listener = listener;
      return this.on(name, once);
    }
    off(name, listener) {
      const list = (this.#listeners.get(name) ?? []).filter((item) => item !== listener && item.listener !== listener);
      if (list.length) this.#listeners.set(name, list);
      else this.#listeners.delete(name);
      return this;
    }
    emit(name, ...args) {
      const list = this.#listeners.get(name);
      if (!list) {
        if (name === "error") throw args[0];
        return false;
      }
      for (const listener of list) listener.apply(this, args);
      return true;
    }
    removeAllListeners(name) {
      if (name === undefined) this.#listeners.clear();
      else this.#listeners.delete(name);
      return this;
    }
    listeners(name) {
      return (this.#listeners.get(name) ?? []).map((item) => item.listener ?? item);
    }
    listenerCount(name) {
      return this.#listeners.get(name)?.length ?? 0;
    }
    eventNames() {
      return [...this.#listeners.keys()];
    }
    setMaxListeners() {
      return this;
    }
  }
  EventEmitter.prototype.addListener = EventEmitter.prototype.on;
  EventEmitter.prototype.removeListener = EventEmitter.prototype.off;
  EventEmitter.EventEmitter = EventEmitter;
  EventEmitter.default = EventEmitter;

  // node:util
  const isDeepStrictEqual = (a, b) => {
    if (Object.is(a, b)) return true;
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
    if (a instanceof Date) return a.getTime() === b.getTime();
    if (a instanceof RegExp) return String(a) === String(b);
    if (a instanceof Map || a instanceof Set) {
      if (a.size !== b.size) return false;
      for (const [key, value] of a.entries()) {
        if (!b.has(key) || (a instanceof Map && !isDeepStrictEqual(value, b.get(key)))) return false;
      }
      return true;
    }
    const keys = Reflect.ownKeys(a);
    if (keys.length !== Reflect.ownKeys(b).length) return false;
    return keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && isDeepStrictEqual(a[key], b[key]));
  };
  const util = {
    inspect: consoleModule.inspect,
    format: (...args) => consoleModule.inspectArgs(args),
    isDeepStrictEqual,
    promisify: (callback) => (...args) =>
      new Promise((resolve, reject) => callback(...args, (error, value) => (error ? reject(error) : resolve(value)))),
    TextEncoder: encoding.TextEncoder,
    TextDecoder: encoding.TextDecoder,
    types: {
      isPromise: (value) => value instanceof Promise,
      isUint8Array: (value) => value instanceof Uint8Array,
      isDate: (value) => value instanceof Date,
      isRegExp: (value) => value instanceof RegExp,
    },
  };
  util.inspect.custom = Symbol.for("nodejs.util.inspect.custom");

  // node:crypto
  const bytesOf = (data, encodingName) =>
    typeof data === "string" ? Buffer.from(data, encodingName) : new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength);
  const createHash = (algorithm) => {
    const name = algorithm.toLowerCase().replace("-", "");
    const parts = [];
    return {
      update(data, encodingName) {
        parts.push(bytesOf(data, encodingName));
        return this;
      },
      digest(encodingName) {
        const digest = Buffer.from(core.ops.op_app_digest(name, Buffer.concat(parts)));
        return encodingName ? digest.toString(encodingName) : digest;
      },
    };
  };
  const nodeCrypto = {
    createHash,
    randomUUID: () => globalThis.crypto.randomUUID(),
    randomBytes: (size) => Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(size))),
    getRandomValues: (view) => globalThis.crypto.getRandomValues(view),
    get webcrypto() {
      return globalThis.crypto;
    },
    get subtle() {
      return globalThis.crypto.subtle;
    },
  };

  // node:sqlite, for in-memory databases, in the app isolates the host gives them: those without a heap limit.
  // Values cross to the host as JSON: a BigInt as `{i}`, a number JSON cannot hold as `{f}`, bytes as an array.
  const sqliteCall = (call) => {
    try {
      return call();
    } catch (error) {
      throw Object.assign(new Error(error.message), { code: "ERR_SQLITE_ERROR" });
    }
  };
  const sqliteParam = (value) => {
    if (value === null || typeof value === "string") return value;
    if (value === undefined) return null;
    if (typeof value === "boolean") return { i: value ? "1" : "0" };
    if (typeof value === "number") return Number.isFinite(value) ? value : { f: String(value) };
    if (typeof value === "bigint") return { i: String(value) };
    if (ArrayBuffer.isView(value)) return [...new Uint8Array(value.buffer, value.byteOffset, value.byteLength)];
    throw Object.assign(new TypeError("Provided value cannot be bound to SQLite parameter."), { code: "ERR_INVALID_ARG_TYPE" });
  };
  const sqliteParams = (args) => {
    // As Node: an object first binds named parameters, and the rest bind in order.
    const named = typeof args[0] === "object" && args[0] !== null && !ArrayBuffer.isView(args[0]) ? args.shift() : null;
    const encoded = named && Object.fromEntries(Object.entries(named).map(([name, value]) => [name, sqliteParam(value)]));
    return JSON.stringify([encoded, ...args.map(sqliteParam)]);
  };
  const sqliteValue = (value) => {
    if (Array.isArray(value)) return new Uint8Array(value);
    if (typeof value === "object" && value !== null) return Number(value.f);
    return value;
  };
  const noBigInts = (enabled) => {
    if (enabled) throw new Error("node:sqlite in days reads integers as numbers only");
  };
  let sqliteDatabase;
  const sqliteStatement = Symbol("sqliteStatement");
  class StatementSync {
    #database;
    #sql;
    #returnArrays;
    constructor(token, database, sql, returnArrays) {
      if (token !== sqliteStatement) throw new TypeError("Illegal constructor");
      this.#database = database;
      this.#sql = sql;
      this.#returnArrays = returnArrays;
    }
    #query(mode, args) {
      const db = sqliteDatabase(this.#database);
      return JSON.parse(sqliteCall(() => core.ops.op_sqlite_query(db, this.#sql, sqliteParams(args), mode)));
    }
    #rows({ columns, rows }) {
      return rows.map((row) => {
        const values = row.map(sqliteValue);
        if (this.#returnArrays) return values;
        const object = { __proto__: null };
        columns.forEach((column, index) => {
          object[column] = values[index];
        });
        return object;
      });
    }
    all(...args) {
      return this.#rows(this.#query("all", args));
    }
    get(...args) {
      return this.#rows(this.#query("get", args))[0];
    }
    run(...args) {
      return this.#query("run", args);
    }
    iterate(...args) {
      return this.all(...args)[Symbol.iterator]();
    }
    setReturnArrays(enabled) {
      this.#returnArrays = Boolean(enabled);
    }
    setReadBigInts(enabled) {
      noBigInts(enabled);
    }
    get sourceSQL() {
      return this.#sql;
    }
  }
  class DatabaseSync {
    #id = null;
    #options;
    static {
      sqliteDatabase = (database) => {
        if (database.#id === null) throw Object.assign(new Error("database is not open"), { code: "ERR_INVALID_STATE" });
        return database.#id;
      };
    }
    constructor(path, options = {}) {
      if (String(path) !== ":memory:") throw new Error(`node:sqlite in days opens only in-memory databases, not ${String(path)}`);
      noBigInts(options.readBigInts);
      this.#options = options;
      if (options.open ?? true) this.open();
    }
    get isOpen() {
      return this.#id !== null;
    }
    open() {
      if (this.#id !== null) throw Object.assign(new Error("database is already open"), { code: "ERR_INVALID_STATE" });
      const options = this.#options;
      this.#id = sqliteCall(() =>
        core.ops.op_sqlite_open(options.enableForeignKeyConstraints ?? true, options.enableDoubleQuotedStringLiterals ?? false),
      );
    }
    close() {
      core.ops.op_sqlite_close(sqliteDatabase(this));
      this.#id = null;
    }
    exec(sql) {
      const db = sqliteDatabase(this);
      sqliteCall(() => core.ops.op_sqlite_query(db, String(sql), "[]", "exec"));
    }
    prepare(sql) {
      const db = sqliteDatabase(this);
      sqliteCall(() => core.ops.op_sqlite_query(db, String(sql), "[]", "prepare"));
      return new StatementSync(sqliteStatement, this, String(sql), this.#options.returnArrays ?? false);
    }
    serialize(dbName = "main") {
      if (dbName !== "main") throw new Error("node:sqlite in days serializes only the main database");
      const db = sqliteDatabase(this);
      return new Uint8Array(sqliteCall(() => core.ops.op_sqlite_serialize(db)));
    }
    deserialize(data, options = {}) {
      if ((options.dbName ?? "main") !== "main") throw new Error("node:sqlite in days deserializes only into the main database");
      const db = sqliteDatabase(this);
      sqliteCall(() => core.ops.op_sqlite_deserialize(db, new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
    }
    [Symbol.dispose]() {
      if (this.#id !== null) this.close();
    }
  }
  const nodeSqlite = { DatabaseSync, StatementSync };

  // cloudflare:workers. Apps read bindings from `env` here, not from the fetch handler's argument.
  const env = {};
  class WorkerEntrypoint {
    constructor(ctx, env) {
      this.ctx = ctx;
      this.env = env;
    }
  }

  // The module loader's `days:` modules re-export these.
  const modules = {
    "node:async_hooks": asyncHooks,
    "node:buffer": { Buffer },
    "node:crypto": nodeCrypto,
    "node:events": EventEmitter,
    "node:process": process,
    "node:util": util,
    "node:sqlite": nodeSqlite,
    "cloudflare:workers": { env, WorkerEntrypoint },
  };

  // What @mekakucity/days/app runs an app's actors on, when its deploy has a state file.
  const actors = {
    open: () => core.ops.op_app_actors_open(),
    sql: (sql, params, mode) => JSON.parse(core.ops.op_app_actors_sql(sql, JSON.stringify(params), mode)),
    closeStore: () => core.ops.op_app_actors_close_store(),
    send: (line) => core.ops.op_app_actors_send(line),
    receive: async () => (await core.ops.op_app_actors_receive()) || null,
    closeActors: () => core.ops.op_app_actors_close(),
  };

  const boot = (vars, assets, hasActors) => {
    if (hasActors) globalThis.__daysApp.actors = actors;
    performance.setTimeOrigin();
    tracing = core.ops.op_telemetry_enabled();
    Object.assign(env, vars);
    for (const [key, value] of Object.entries(vars)) if (typeof value === "string") process.env[key] = value;
    if (assets !== null) env.ASSETS = {
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const body = core.ops.op_app_asset(assets, decodeURIComponent(url.pathname));
        if (body === null) return new Response("Not Found", { status: 404 });
        return new Response(body, { headers: { "content-type": contentType(url.pathname) } });
      },
    };
  };
  const contentType = (path) => {
    const types = {
      html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8",
      css: "text/css; charset=utf-8", json: "application/json", svg: "image/svg+xml", png: "image/png",
      jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", ico: "image/x-icon", wasm: "application/wasm",
      txt: "text/plain; charset=utf-8", woff2: "font/woff2",
    };
    return types[path.split(".").pop()?.toLowerCase()] ?? "application/octet-stream";
  };

  // Runs the app's fetch handler for request `id`, whose body, if any, is the resource `bodyRid`. The response
  // goes back through `op_app_respond_head`, `op_app_respond_chunk` for each piece of the body as the app produces
  // it, and `op_app_respond_end`; or `op_app_respond_error` instead of whatever has not been sent yet.
  const inFlight = new Map();
  // Requests until their response and waitUntil work ended.
  const running = new Set();
  const serve = (main, id, method, url, headers, bodyRid) => {
    const controller = new AbortController();
    const { signal } = controller;
    inFlight.set(id, controller);
    // The request's server span: its handler, and what the handler calls, run inside it.
    const span = trace.start(`${method} ${new URL(url).pathname}`, 2, { url }, remoteParent(headers.find(([name]) => name.toLowerCase() === "traceparent")?.[1]));
    let status = null;
    const work = trace.run(span ?? traceContext.get(), () => (async () => {
      const body = bodyRid === null ? null : bodyStream(bodyRid, signal);
      const request = new Request(url, { method, headers, body, signal, duplex: "half" });
      const waiting = [];
      const ctx = { waitUntil: (promise) => waiting.push(promise), passThroughOnException() {}, props: {} };
      const response = await main.default.fetch(request, env, ctx);
      signal.throwIfAborted();
      status = response.status;
      core.ops.op_app_respond_head(id, response.status, [...response.headers]);
      if (response.body !== null) {
        const reader = response.body.getReader();
        signal.addEventListener("abort", () => reader.cancel(signal.reason).catch(() => {}), { once: true });
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          // Waits while the client is behind, so the app reads no further ahead of it.
          if (!(await core.ops.op_app_respond_chunk(id, value))) controller.abort(new DOMException("The client went away", "AbortError"));
          signal.throwIfAborted();
        }
      }
      signal.throwIfAborted();
      core.ops.op_app_respond_end(id);
      span?.end({ http_status: status, ok: status < 500 });
      // A client that goes away after this no longer aborts the request.
      inFlight.delete(id);
      for (const result of await Promise.allSettled(waiting)) {
        if (result.status === "rejected") console.error("waitUntil rejected:", result.reason);
      }
    })()
      .catch((error) => {
        const message = signal.aborted ? "The request was aborted" : String(error?.stack ?? error);
        // Before its head, days answers the request with 500.
        span?.end({ http_status: status ?? 500, ok: false, error: message });
        core.ops.op_app_respond_error(id, message);
      }))
      .finally(() => {
        inFlight.delete(id);
        running.delete(work);
      });
    running.add(work);
  };
  // Once the host stopped sending requests: lets the ones in flight end, then the app's actors finish their running
  // actions and close.
  const drain = async () => {
    while (running.size > 0) await Promise.allSettled([...running]);
    await globalThis.__daysActors?.close();
  };
  const abort = (id) => inFlight.get(id)?.abort(new DOMException("The request was aborted", "AbortError"));

  core.setUnhandledPromiseRejectionHandler((_promise, reason) => {
    console.error("Unhandled promise rejection:", reason);
    return true;
  });

  define("__daysApp", { boot, serve, abort, drain, modules, trace });
})();
