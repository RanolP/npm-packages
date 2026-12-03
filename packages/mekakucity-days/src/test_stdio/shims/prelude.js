// Runs once after bootstrap in the test heap: node-compat globals that vitest's worker path reads synchronously.
(() => {
  const core = globalThis.Deno.core;
  const ops = core.ops;
  globalThis.__ktest = {
    ops,
    evalContext: core.evalContext,
    serialize: core.serialize,
    deserialize: core.deserialize,
  };

  const base = performance.now.bind(performance);
  const now = () => ops.op_k_test_now();
  try {
    Object.defineProperty(performance, "now", { value: now, configurable: true, writable: true });
  } catch {
    void base;
  }

  const listeners = new Map();
  const add = (event, fn, once) => {
    const list = listeners.get(event) ?? [];
    list.push({ fn, once });
    listeners.set(event, list);
    return process;
  };
  const patch = {
    on: (event, fn) => add(event, fn, false),
    addListener: (event, fn) => add(event, fn, false),
    once: (event, fn) => add(event, fn, true),
    prependListener: (event, fn) => {
      add(event, fn, false);
      const list = listeners.get(event);
      list.unshift(list.pop());
      return process;
    },
    off: (event, fn) => {
      const list = listeners.get(event) ?? [];
      const at = list.findIndex((entry) => entry.fn === fn);
      if (at >= 0) list.splice(at, 1);
      return process;
    },
    removeListener: (event, fn) => process.off(event, fn),
    removeAllListeners: (event) => {
      if (event === undefined) listeners.clear();
      else listeners.delete(event);
      return process;
    },
    listeners: (event) => (listeners.get(event) ?? []).map((entry) => entry.fn),
    listenerCount: (event) => (listeners.get(event) ?? []).length,
    emit: (event, ...args) => {
      const list = [...(listeners.get(event) ?? [])];
      for (const entry of list) {
        if (entry.once) process.off(event, entry.fn);
        entry.fn.apply(process, args);
      }
      return list.length > 0;
    },
    memoryUsage: Object.assign(() => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }), { rss: () => 0 }),
    cwd: () => ops.op_k_test_cwd(),
  };
  for (const [key, value] of Object.entries(patch)) {
    try {
      Object.defineProperty(process, key, { value, configurable: true, writable: true });
    } catch {}
  }

  core.setUnhandledPromiseRejectionHandler((promise, reason) => {
    if (process.listenerCount("unhandledRejection") === 0) return false;
    process.emit("unhandledRejection", reason, promise);
    return true;
  });
  const uncaught = (event) => {
    if (process.listenerCount("uncaughtException") === 0) return;
    event.preventDefault?.();
    process.emit("uncaughtException", event.error ?? event.message, "uncaughtException");
  };
  globalThis.addEventListener?.("error", uncaught);

  if (typeof globalThis.MessageChannel === "undefined") {
    class Port {
      #peer = null;
      #queue = [];
      #handlers = new Map();
      onmessage = null;
      onmessageerror = null;
      static link(a, b) {
        a.#peer = b;
        b.#peer = a;
      }
      postMessage(data) {
        const peer = this.#peer;
        if (!peer) return;
        const message = core.deserialize(core.serialize(data));
        setTimeout(() => peer.#deliver(message), 0);
      }
      #deliver(data) {
        const event = { data, target: this };
        if (typeof this.onmessage === "function") this.onmessage(event);
        for (const fn of this.#handlers.get("message") ?? []) fn.call(this, event);
        void this.#queue;
      }
      addEventListener(type, fn) {
        const list = this.#handlers.get(type) ?? [];
        list.push(fn);
        this.#handlers.set(type, list);
      }
      removeEventListener(type, fn) {
        const list = this.#handlers.get(type) ?? [];
        const at = list.indexOf(fn);
        if (at >= 0) list.splice(at, 1);
      }
      on(type, fn) {
        this.addEventListener(type, (event) => fn(type === "message" ? event.data : event));
        return this;
      }
      once(type, fn) {
        return this.on(type, fn);
      }
      off() {
        return this;
      }
      start() {}
      ref() {}
      unref() {}
      close() {
        this.#peer = null;
      }
    }
    globalThis.MessagePort ??= Port;
    globalThis.MessageChannel = class MessageChannel {
      constructor() {
        this.port1 = new Port();
        this.port2 = new Port();
        Port.link(this.port1, this.port2);
      }
    };
  }

  if (typeof console.Console === "undefined") {
    const text = (value) => {
      if (typeof value === "string") return value;
      if (value instanceof Error) return value.stack ?? String(value);
      try {
        return typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
      } catch {
        return String(value);
      }
    };
    console.Console = class Console {
      constructor(options, maybeStderr) {
        const out = options && typeof options.write === "function" ? options : options?.stdout;
        const err = maybeStderr ?? options?.stderr ?? out;
        const write = (stream) => (...args) => stream?.write?.(args.map(text).join(" ") + "\n");
        this.log = this.info = this.debug = write(out);
        this.error = this.warn = this.trace = write(err);
        this.dir = (value) => write(out)(value);
        this.assert = (ok, ...rest) => ok || write(err)("Assertion failed", ...rest);
        this.group = this.groupEnd = this.table = this.time = this.timeEnd = this.timeLog = this.count = this.countReset = () => {};
      }
    };
  }
})();
