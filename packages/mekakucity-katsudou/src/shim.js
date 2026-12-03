// Replaces the nondeterministic globals with katsudou ops. Every op is synchronous; completions
// (timer fires, fetch results) are pushed in by the host through __kDispatch, one per quiescent point.
(() => {
  const ops = Deno.core.ops;
  const encode = (text) => Deno.core.encode(text);
  const decode = (bytes) => Deno.core.decode(bytes);
  const NativeDate = globalThis.Date;
  const clock = (kind) => ops.op_k_clock(kind);

  globalThis.Date = new Proxy(NativeDate, {
    construct(target, args, newTarget) {
      return Reflect.construct(target, args.length === 0 ? [clock("now")] : args, newTarget);
    },
    apply() {
      return new NativeDate(clock("now")).toString();
    },
    get(target, property) {
      if (property === "now") return () => clock("now");
      return Reflect.get(target, property, target);
    },
  });
  globalThis.performance = { now: () => clock("perf"), timeOrigin: 0 };
  Math.random = () => ops.op_k_random_f64();
  globalThis.crypto = {
    getRandomValues(array) {
      if (!ArrayBuffer.isView(array) || array instanceof Float32Array || array instanceof Float64Array || array instanceof DataView) {
        throw new TypeError("crypto.getRandomValues requires an integer typed array");
      }
      if (array.byteLength > 65536) throw new Error("QuotaExceededError");
      ops.op_k_random_fill(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
      return array;
    },
    randomUUID: () => ops.op_k_random_uuid(),
    // SubtleCrypto is deterministic (digest, HMAC, AES-GCM), so it comes from the ext module; random draws stay on the seeded ops above.
    get subtle() {
      return Deno.core.loadExtScript("ext:deno_crypto/00_crypto.js").crypto.subtle;
    },
  };

  const timers = new Map();
  const arm = (interval) => (callback, delay, ...args) => {
    if (typeof callback !== "function") throw new TypeError("timer callback must be a function");
    delay = Number(delay);
    if (!(delay >= 0)) delay = 0;
    delay = Math.min(Math.trunc(delay), 2147483647);
    const id = ops.op_k_timer_set(delay, interval);
    timers.set(id, { callback, args, interval });
    return id;
  };
  const disarm = (id) => {
    if (timers.delete(id)) ops.op_k_timer_clear(id);
  };
  globalThis.setTimeout = arm(false);
  globalThis.setInterval = arm(true);
  globalThis.clearTimeout = disarm;
  globalThis.clearInterval = disarm;

  class Headers {
    #map = new Map();
    constructor(init) {
      if (init instanceof Headers) init.forEach((value, key) => this.append(key, value));
      else if (Array.isArray(init)) for (const [key, value] of init) this.append(key, value);
      else if (init) for (const key of Object.keys(init)) this.append(key, init[key]);
    }
    append(key, value) {
      key = String(key).toLowerCase();
      this.#map.set(key, this.#map.has(key) ? this.#map.get(key) + ", " + String(value) : String(value));
    }
    set(key, value) { this.#map.set(String(key).toLowerCase(), String(value)); }
    get(key) { return this.#map.get(String(key).toLowerCase()) ?? null; }
    has(key) { return this.#map.has(String(key).toLowerCase()); }
    delete(key) { this.#map.delete(String(key).toLowerCase()); }
    forEach(callback, thisArg) { for (const [key, value] of this.#map) callback.call(thisArg, value, key, this); }
    entries() { return this.#map.entries(); }
    keys() { return this.#map.keys(); }
    values() { return this.#map.values(); }
    [Symbol.iterator]() { return this.#map.entries(); }
  }

  class Response {
    #bytes;
    #used = false;
    constructor(body, init = {}) {
      this.#bytes = body == null ? new Uint8Array(0) : typeof body === "string" ? encode(body) : new Uint8Array(body);
      this.status = init.status ?? 200;
      this.statusText = init.statusText ?? "";
      this.ok = this.status >= 200 && this.status < 300;
      this.headers = new Headers(init.headers);
      this.url = init.url ?? "";
    }
    get bodyUsed() { return this.#used; }
    #take() {
      if (this.#used) throw new TypeError("Body has already been consumed");
      this.#used = true;
      return this.#bytes;
    }
    async arrayBuffer() { const bytes = this.#take(); return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); }
    async text() { return decode(this.#take()); }
    async json() { return JSON.parse(decode(this.#take())); }
  }

  const pending = new Map();
  globalThis.Headers = Headers;
  globalThis.Response = Response;
  globalThis.fetch = (input, init = {}) => new Promise((resolve, reject) => {
    try {
      const url = typeof input === "string" ? input : String(input?.url ?? input);
      const method = String(init.method ?? "GET").toUpperCase();
      const headers = [];
      new Headers(init.headers).forEach((value, key) => headers.push([key, value]));
      let body = new Uint8Array(0);
      const hasBody = init.body != null;
      if (hasBody) {
        const raw = init.body;
        body = typeof raw === "string" ? encode(raw)
          : raw instanceof ArrayBuffer ? new Uint8Array(raw)
          : ArrayBuffer.isView(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : encode(String(raw));
      }
      const id = ops.op_k_fetch(url, method, headers, body, hasBody);
      pending.set(id, { resolve, reject, url });
    } catch (error) {
      reject(error);
    }
  });

  globalThis.__kDispatch = (event) => {
    if (event.t === "timer") {
      const timer = timers.get(event.id);
      if (!timer) return;
      if (!timer.interval) timers.delete(event.id);
      timer.callback(...timer.args);
    } else if (event.t === "fetch") {
      const request = pending.get(event.id);
      pending.delete(event.id);
      if (!request) return;
      if (event.error) request.reject(new TypeError("fetch failed: " + event.error));
      else request.resolve(new Response(ops.op_k_fetch_body(event.id), { status: event.status, headers: event.headers, url: request.url }));
    } else if (event.t === "proc") {
      globalThis.__kProcEvent?.(event);
    }
  };
  globalThis.__kReset = () => { timers.clear(); pending.clear(); globalThis.__kProcReset?.(); };
})();
