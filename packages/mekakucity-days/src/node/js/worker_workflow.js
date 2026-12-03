// Worker mode: the Workflows engine. Durable state lives in SQLite behind the op_k_wf_* ops (src/workflow.rs, which
// documents the tables and the resume algorithm); this file runs instances of the bundle's WorkflowEntrypoint classes.
(() => {
  const ops = Deno.core.ops;
  const MAX_STEP_NAME = 256;
  const MAX_RESULT = 1024 * 1024;
  const MAX_SLEEP_CHUNK = 2 ** 31 - 1;
  // Per-heap state is read lazily: this script runs inside the startup snapshot, where no store or env exists yet.
  const defaultDelay = () => {
    const baseOverride = Number(ops.op_k_wf_retry_base());
    return Number.isFinite(baseOverride) && baseOverride > 0 ? baseOverride : 1000;
  };
  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const nonRetryable = (e) => !!e && typeof e === "object" && e.name === "NonRetryableError";
  const describe = (e) => String((e && (e.stack || e.message)) || e);

  // JSON that keeps the values apps put in step results and params: Date, BigInt, Map, Set, bytes. A plain JSON
  // round trip turns a Date into a string, which breaks callers that read a step result as the value it returned.
  const TAG = "$k";
  const enc = (value) => JSON.stringify(value, function (key, v) {
    const raw = this[key];
    if (raw instanceof Date) return { [TAG]: "date", v: Number.isNaN(raw.getTime()) ? null : raw.toISOString() };
    if (typeof raw === "bigint") return { [TAG]: "bigint", v: raw.toString() };
    if (raw instanceof Map) return { [TAG]: "map", v: [...raw.entries()] };
    if (raw instanceof Set) return { [TAG]: "set", v: [...raw.values()] };
    if (raw instanceof Uint8Array) return { [TAG]: "bytes", v: Array.from(raw) };
    if (v && typeof v === "object" && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, TAG)) return { [TAG]: "obj", v: { ...v } };
    return v;
  });
  const dec = (text) => JSON.parse(text, (key, v) => {
    if (!v || typeof v !== "object" || Array.isArray(v) || !Object.prototype.hasOwnProperty.call(v, TAG)) return v;
    switch (v[TAG]) {
      case "date": return v.v === null ? new Date(NaN) : new Date(v.v);
      case "bigint": return BigInt(v.v);
      case "map": return new Map(v.v);
      case "set": return new Set(v.v);
      case "bytes": return Uint8Array.from(v.v);
      case "obj": return v.v;
      default: return v;
    }
  });

  let bindings = [];
  let classOf = new Map();
  const loadBindings = () => { bindings = ops.op_k_wf_bindings(); classOf = new Map(bindings); };
  const running = new Map();
  let envGetter;

  function makeStep(binding, id) {
    const seen = new Map();
    const unique = (name) => {
      if (typeof name !== "string" || name.length === 0 || name.length > MAX_STEP_NAME) {
        throw new NonRetryable("step name must be 1.." + MAX_STEP_NAME + " characters");
      }
      const n = (seen.get(name) ?? 0) + 1;
      seen.set(name, n);
      return n === 1 ? name : name + "-" + n;
    };
    return {
      async do(name, a, b) {
        const config = typeof a === "function" ? {} : a ?? {};
        const callback = typeof a === "function" ? a : b;
        const key = unique(name);
        const recorded = ops.op_k_wf_step_get(binding, id, key);
        if (recorded && recorded.kind === "do") return recorded.result === null ? undefined : dec(recorded.result);
        const limit = config.retries?.limit ?? 5;
        const delay = typeof config.retries?.delay === "number" ? config.retries.delay : defaultDelay();
        const backoff = config.retries?.backoff ?? "exponential";
        for (let attempt = 0; ; attempt++) {
          try {
            const value = await callback({ attempt: attempt + 1 });
            const json = value === undefined ? null : enc(value);
            if (json !== null && json.length > MAX_RESULT) throw new NonRetryable("step result exceeds 1 MiB");
            ops.op_k_wf_step_put(binding, id, key, "do", json, null, Date.now());
            return json === null ? undefined : dec(json);
          } catch (e) {
            if (nonRetryable(e) || attempt >= limit) throw e;
            const wait = backoff === "constant" ? delay : backoff === "linear" ? delay * (attempt + 1) : delay * 2 ** attempt;
            await sleepMs(Math.min(wait, 30000));
          }
        }
      },
      async sleep(name, duration) {
        const key = unique(name);
        const ms = typeof duration === "number" ? duration : parseDuration(duration);
        let row = ops.op_k_wf_step_get(binding, id, key);
        if (!row) {
          ops.op_k_wf_step_put(binding, id, key, "sleep", null, Date.now() + ms, Date.now());
          row = { wake_at: Date.now() + ms, done: false };
        }
        if (row.done) return;
        for (let left = row.wake_at - Date.now(); left > 0; left = row.wake_at - Date.now()) {
          await sleepMs(Math.min(left, MAX_SLEEP_CHUNK));
        }
        ops.op_k_wf_step_done(binding, id, key, Date.now());
      },
      async sleepUntil(name, timestamp) {
        const at = timestamp instanceof Date ? timestamp.getTime() : Number(timestamp);
        return this.sleep(name, Math.max(0, at - Date.now()));
      },
    };
  }

  class NonRetryable extends Error {
    constructor(message) { super(message); this.name = "NonRetryableError"; }
  }

  globalThis.__kValueCodec = { enc, dec, NonRetryable };

  const UNITS = { second: 1000, minute: 60000, hour: 3600000, day: 86400000, week: 604800000, month: 2592000000, year: 31536000000 };
  function parseDuration(text) {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(millisecond|ms|second|minute|hour|day|week|month|year)s?\s*$/.exec(String(text));
    if (!m) throw new NonRetryable("invalid duration " + text);
    return Number(m[1]) * (m[2] === "ms" || m[2] === "millisecond" ? 1 : UNITS[m[2]]);
  }

  function launch(binding, id, params, createdAt) {
    const key = binding + "/" + id;
    if (running.has(key)) return;
    ops.op_k_wf_active(1);
    const done = (async () => {
      try {
        const Class = globalThis.__kNs[classOf.get(binding)];
        if (typeof Class !== "function") throw new NonRetryable("workflow class " + classOf.get(binding) + " is not exported");
        const instance = new Class({ waitUntil() {}, passThroughOnException() {} }, envGetter());
        const event = { payload: dec(params), timestamp: new Date(createdAt), instanceId: id };
        const output = await instance.run(event, makeStep(binding, id));
        ops.op_k_wf_finish(binding, id, "complete", output === undefined ? null : enc(output), null, Date.now());
      } catch (e) {
        console.error("workflow " + key + " failed:", describe(e));
        ops.op_k_wf_finish(binding, id, "errored", null, describe(e), Date.now());
      } finally {
        running.delete(key);
        ops.op_k_wf_active(-1);
      }
    })();
    running.set(key, done);
  }

  function instanceHandle(binding, id) {
    return {
      id,
      async status() {
        const row = ops.op_k_wf_instance(binding, id);
        if (!row) throw new Error("instance.not_found");
        return { status: row.status === "running" ? "running" : row.status, error: row.error ?? undefined, output: row.output === null ? undefined : dec(row.output) };
      },
      async pause() {}, async resume() {}, async terminate() {}, async restart() {}, async sendEvent() {},
    };
  }

  function createOne(binding, options) {
    const id = options?.id ?? globalThis.crypto.randomUUID();
    const params = enc(options?.params ?? null);
    const now = Date.now();
    // Persisted (fsync) before the caller hears about it; an existing id of any status is skipped.
    if (ops.op_k_wf_create(binding, id, params, now)) launch(binding, id, params, now);
    return { id, created: false };
  }

  function makeBinding(binding) {
    return {
      async create(options) {
        const id = options?.id;
        if (id !== undefined && ops.op_k_wf_instance(binding, id)) throw new Error("instance.already_exists");
        const made = createOne(binding, options);
        return instanceHandle(binding, made.id);
      },
      async createBatch(batch) {
        return batch.map((options) => instanceHandle(binding, createOne(binding, options).id));
      },
      async get(id) {
        if (!ops.op_k_wf_instance(binding, id)) throw new Error("instance.not_found");
        return instanceHandle(binding, id);
      },
    };
  }

  globalThis.__kWfBind = (env, getEnv) => {
    envGetter = getEnv;
    loadBindings();
    for (const [binding] of bindings) env[binding] = makeBinding(binding);
  };
  // Called once at startup, after the module loaded and env exists.
  globalThis.__kWfResume = () => {
    loadBindings();
    if (bindings.length === 0) return;
    for (const row of ops.op_k_wf_pending()) launch(row.binding, row.id, row.params, row.created_at);
  };
})();
