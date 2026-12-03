// Durable Object transport and storage. RPC settlement is the Rust transaction boundary.
(() => {
  const ops = Deno.core.ops;
  const { enc, dec, NonRetryable } = globalThis.__kValueCodec;
  const encode = (v) => v === undefined ? null : enc(v);
  const decode = (v) => v === null ? undefined : dec(v);
  const objectId = (className, text) => Object.freeze({
    name: text.startsWith("name:") ? text.slice(5) : undefined,
    toString: () => text,
    equals: (other) => other?.toString() === text && other?.__class === className,
    __class: className,
  });
  const validId = (text) => typeof text === "string" && (text.startsWith("name:") || /^unique:[0-9a-f-]{36}$/.test(text));
  globalThis.__kDoBind = (env) => {
    for (const [binding, className] of ops.op_k_do_bindings()) {
      env[binding] = {
        idFromName: (name) => objectId(className, "name:" + String(name)),
        newUniqueId: () => objectId(className, "unique:" + crypto.randomUUID()),
        idFromString(text) {
          if (!validId(text)) throw new TypeError("invalid Durable Object id");
          return objectId(className, text);
        },
        get(id) {
          if (id?.__class !== className || !validId(id.toString())) throw new TypeError("id belongs to another namespace");
          return new Proxy({ id }, {
            get(target, method) {
              if (method === "id") return target.id;
              if (method === "then" || typeof method !== "string") return undefined;
              return async (...args) => {
                const fetchCall = method === "fetch";
                ops.op_k_do_depth_check();
                if (fetchCall) {
                  const request = new Request(...args);
                  args = [{ method: request.method, url: request.url, headers: [...request.headers],
                    body: request.body === null ? null : new Uint8Array(await request.arrayBuffer()) }];
                }
                const result = JSON.parse(await ops.op_k_do_call(className, id.toString(), fetchCall ? "__fetch" : method, enc(args)));
                if (result.ok) {
                  const value = decode(result.value);
                  return fetchCall ? new Response(value.body, { status: value.status, statusText: value.statusText, headers: value.headers }) : value;
                }
                const error = result.name === "NonRetryableError" ? new NonRetryable(result.message) : new Error(result.message);
                error.name = result.name;
                throw error;
              };
            },
          });
        },
      };
    }
  };
  const kv = {
    get(key) { return decode(ops.op_k_do_get(String(key))); },
    put(key, value) {
      const text = encode(value);
      if (text === null) throw new TypeError("cannot store undefined");
      ops.op_k_do_put(String(key), text);
    },
    delete(key) { return ops.op_k_do_delete(String(key)); },
    list(options = {}) {
      const rows = ops.op_k_do_list().filter(([key]) =>
        (options.prefix === undefined || key.startsWith(options.prefix)) &&
        (options.start === undefined || key >= options.start) &&
        (options.startAfter === undefined || key > options.startAfter) &&
        (options.end === undefined || key < options.end));
      if (options.reverse) rows.reverse();
      return new Map(rows.slice(0, options.limit).map(([key, value]) => [key, dec(value)]));
    },
  };
  const storage = {
    kv,
    async get(key) { return kv.get(key); },
    async put(key, value) { kv.put(key, value); },
    async delete(key) {
      return Array.isArray(key) ? key.reduce((count, item) => count + Number(kv.delete(item)), 0) : kv.delete(key);
    },
    async list(options) { return kv.list(options); },
    async getAlarm() { return ops.op_k_do_alarm_get(); },
    async setAlarm(time) {
      const at = Number(time);
      if (!Number.isSafeInteger(at) || at < 0) throw new TypeError("invalid alarm time");
      ops.op_k_do_alarm_set(at);
    },
    async deleteAlarm() { ops.op_k_do_alarm_delete(); },
    transactionSync(callback) {
      ops.op_k_do_control(0);
      try {
        const value = callback();
        if (value && typeof value.then === "function") throw new TypeError("transactionSync callback must be synchronous");
        ops.op_k_do_control(1);
        return value;
      } catch (error) {
        ops.op_k_do_control(2);
        throw error;
      }
    },
    async deleteAll() { ops.op_k_do_control(3); },
  };
  // Katsudou.lock(key): FIFO per (actor, key); released by release() or, at the latest, when the invocation's heap is disposed.
  globalThis.Katsudou ??= {};
  globalThis.Katsudou.lock = async (key) => {
    key = String(key);
    const token = await ops.op_k_lock_acquire(key);
    let released = false;
    return { release() { if (released) return; released = true; ops.op_k_lock_release(key, token); } };
  };
  let Class;
  let context;
  const pending = new Set();
  globalThis.__kDoInit = (className, id) => {
    Class = globalThis.__kNs[className];
    if (typeof Class !== "function") throw new Error("DO class " + className + " is not exported");
    context = {
      id: objectId(className, id), storage,
      waitUntil(value) {
        const work = Promise.resolve(value).catch((error) => console.error("DO waitUntil rejected:", error));
        pending.add(work);
        ops.op_k_do_waiting(1);
        work.finally(() => { pending.delete(work); ops.op_k_do_waiting(-1); });
      },
    };
  };
  // Each call enters the stateful actor as its own invocation; the driver commits and replies once the handler settles.
  globalThis.__kDoStart = (id, method, args) => {
    // Whatever happens, the call must settle: a rejection here becomes a fixed error payload.
    __kDoInvoke(method, args).then((text) => ops.op_k_do_settle(id, text)).catch(() =>
      ops.op_k_do_settle(id, JSON.stringify({ ok: false, name: "Error", message: "unformattable error" })));
  };
  globalThis.__kDoInvoke = async (method, args) => {
    try {
      // One heap serves one invocation, so this instance is born here and dies with the heap.
      const instance = new Class(context, globalThis.__kGetEnv());
      if (method === "__fetch") {
        const [input] = dec(args);
        const request = new Request(input.url, { method: input.method, headers: input.headers,
          ...(input.body === null ? {} : { body: input.body }) });
        const response = await instance.fetch(request);
        if (!(response instanceof Response)) throw new TypeError("DO fetch must return a Response");
        const body = response.body === null ? null : new Uint8Array(await response.arrayBuffer());
        return JSON.stringify({ ok: true, value: enc({ status: response.status, statusText: response.statusText, headers: [...response.headers], body }) });
      }
      if (method === "__alarm") method = "alarm";
      if (method === "constructor" || method.startsWith("__") || typeof instance[method] !== "function") throw new TypeError("unknown DO RPC method " + method);
      const value = await instance[method](...dec(args));
      return JSON.stringify({ ok: true, value: encode(value) });
    } catch (error) {
      let name = "Error", message = "unformattable error";
      try { name = String(error?.name ?? "Error"); message = String(error?.message ?? error); } catch {}
      return JSON.stringify({ ok: false, name, message });
    }
  };
})();
