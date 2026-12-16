// The web APIs an actor isolate gets on top of a bare deno_core runtime. Anything printed goes to stderr:
// stdout carries the protocol with the test process.
((core) => {
  "use strict";
  const define = (name, value) =>
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });

  const show = (value) => {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.stack ?? String(value);
    try {
      return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? `${item}n` : item)) ?? String(value);
    } catch {
      return String(value);
    }
  };
  const print = (...args) => core.print(`${args.map(show).join(" ")}\n`, true);
  define("console", { log: print, info: print, warn: print, error: print, debug: print, trace: print });

  define("structuredClone", (value) => core.structuredClone(value));

  // Timers not yet fired or cleared. A startup snapshot cannot keep them: their wheel lives outside the heap.
  const live = new Set();
  const timer = (repeat) => (callback, ms = 0, ...args) => {
    if (typeof callback !== "function") throw new TypeError("Timer callback must be a function");
    const handle = core.createTimer((...values) => {
      if (!repeat) live.delete(handle);
      return callback(...values);
    }, ms, args, repeat, true);
    live.add(handle);
    return handle;
  };
  const clear = (handle) => {
    if (handle && typeof handle === "object") {
      live.delete(handle);
      core.cancelTimer(handle);
    }
  };
  // Read by `days --snapshot` once the bundle ran, then removed.
  define("__daysLiveTimers", () => live.size);
  define("setTimeout", timer(false));
  define("setInterval", timer(true));
  define("clearTimeout", clear);
  define("clearInterval", clear);

  define("TextEncoder", class TextEncoder {
    get encoding() {
      return "utf-8";
    }
    encode(input = "") {
      return core.encode(String(input));
    }
  });
  define("TextDecoder", class TextDecoder {
    get encoding() {
      return "utf-8";
    }
    decode(input = new Uint8Array()) {
      const bytes = ArrayBuffer.isView(input)
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : new Uint8Array(input);
      return core.decode(bytes);
    }
  });

  const getRandomValues = (view) => {
    if (!ArrayBuffer.isView(view) || view instanceof Float32Array || view instanceof Float64Array || view instanceof DataView) {
      throw new TypeError("getRandomValues expects an integer typed array");
    }
    core.ops.op_days_random(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    return view;
  };
  const randomUUID = () => {
    const bytes = getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  define("crypto", Object.freeze({ getRandomValues, randomUUID }));

  // An unhandled rejection is logged; it must not stop the actor's event loop.
  core.setUnhandledPromiseRejectionHandler((_promise, reason) => {
    print("Unhandled promise rejection in actor isolate:", reason);
    return true;
  });
})(Deno.core);
