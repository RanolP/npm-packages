// Worker mode: the web globals that bootstrap.js does not define.
(() => {
  const core = Deno.core;
  const lazy = (name, load, pick) => {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      enumerable: false,
      get() {
        const value = pick(load());
        Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });
        return value;
      },
      set(value) {
        Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });
      },
    });
  };
  const mod = (spec) => { let m; return () => (m ??= core.loadExtScript(spec)); };
  const headers = mod("ext:deno_fetch/20_headers.js");
  const request = mod("ext:deno_fetch/23_request.js");
  const response = mod("ext:deno_fetch/23_response.js");
  const formdata = mod("ext:deno_fetch/21_formdata.js");
  const file = mod("ext:deno_web/09_file.js");
  const streams = mod("ext:deno_web/06_streams.js");
  const clone = mod("ext:deno_web/02_structured_clone.js");
  const kfetch = mod("ext:katsudou/worker_fetch.js");
  lazy("Headers", headers, (m) => m.Headers);
  lazy("Request", request, (m) => m.Request);
  lazy("Response", response, (m) => m.Response);
  lazy("FormData", formdata, (m) => m.FormData);
  lazy("Blob", file, (m) => m.Blob);
  lazy("File", file, (m) => m.File);
  for (const n of [
    "ReadableStream", "ReadableStreamDefaultReader", "ReadableStreamBYOBReader", "ReadableByteStreamController",
    "ReadableStreamDefaultController", "ReadableStreamBYOBRequest", "ByteLengthQueuingStrategy", "CountQueuingStrategy",
    "TransformStream", "TransformStreamDefaultController", "WritableStream", "WritableStreamDefaultController",
    "WritableStreamDefaultWriter",
  ]) lazy(n, streams, (m) => m[n === "ReadableStreamBYOBRequest" ? "BYOBRequest" : n]);
  lazy("structuredClone", clone, (m) => m.structuredClone);
  lazy("fetch", kfetch, (m) => m.fetch);
  // The origin is taken at first use inside the invocation, not at snapshot time.
  lazy("performance", () => { const origin = Date.now(); return { now: () => Date.now() - origin, timeOrigin: origin, mark() {}, measure() {} }; }, (m) => m);
  lazy("navigator", () => ({ userAgent: "Cloudflare-Workers", product: "Gecko" }), (m) => m);
  lazy("crypto", mod("ext:deno_crypto/00_crypto.js"), (m) => m.crypto);
  globalThis.self = globalThis;

  const ops = core.ops;
  let env;
  const buildEnv = () => {
    const cfg = ops.op_k_worker_config();
    const e = { ...cfg.vars };
    if (cfg.assets) {
      e.ASSETS = {
        async fetch(input, init) {
          const req = input instanceof Request ? input : new Request(input, init);
          const path = decodeURIComponent(new URL(req.url).pathname);
          const type = ops.op_k_asset_stat(path);
          if (type === "") return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain;charset=UTF-8" } });
          const body = req.method === "HEAD" ? null : ops.op_k_asset_read(path);
          return new Response(body, { status: 200, headers: { "content-type": type } });
        },
      };
    }
    return e;
  };
  globalThis.__kGetEnv = () => {
    if (env === undefined) {
      env = buildEnv();
      globalThis.__kEnv = env;
      globalThis.__kWfBind?.(env, globalThis.__kGetEnv);
      globalThis.__kDoBind?.(env, globalThis.__kGetEnv);
    }
    return env;
  };
  const pendingWork = new Set();
  globalThis.__kDispatch = async (id) => {
    try {
      const head = ops.op_k_worker_take(id);
      const body = ops.op_k_worker_body(id);
      const hasBody = head.method !== "GET" && head.method !== "HEAD" && body.length > 0;
      const req = new Request(head.url, { method: head.method, headers: head.headers, body: hasBody ? body : undefined });
      globalThis.__kGetEnv();
      const ctx = {
        waitUntil(p) {
          const tracked = Promise.resolve(p).catch((e) => console.error("waitUntil rejected:", e));
          pendingWork.add(tracked);
          tracked.finally(() => pendingWork.delete(tracked));
        },
        passThroughOnException() {},
      };
      const handler = globalThis.__kNs.default;
      if (!handler || typeof handler.fetch !== "function") throw new TypeError("worker has no default export with fetch()");
      const res = await handler.fetch(req, env, ctx);
      const bytes = new Uint8Array(await res.arrayBuffer());
      const headers = [];
      res.headers.forEach((v, k) => headers.push([k, v]));
      ops.op_k_worker_respond(id, res.status, res.statusText, headers, bytes);
    } catch (e) {
      ops.op_k_worker_fail(id, String(e && e.stack || e));
    }
  };
})();
