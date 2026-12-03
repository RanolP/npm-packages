// Outbound fetch for worker mode, built on the Rust op_k_wfetch.
(function () {
  const { core } = Deno;
  const { op_k_wfetch, op_k_wfetch_abort, op_k_wfetch_close, op_k_wfetch_read } = core.ops;
  const { Request } = core.loadExtScript("ext:deno_fetch/23_request.js");
  const { Response } = core.loadExtScript("ext:deno_fetch/23_response.js");
  const NULL_BODY = new Set([101, 204, 205, 304]);
  let sequence = 0;
  // Stateful Actor: a body stream nobody can reach any more still owns a native connection; release it on collection.
  // The registry tracks the stream's underlying source (which the stream keeps alive), not the Response wrapper,
  // so a reader that outlives the Response keeps the body open. Closing also cancels a pending native read.
  const orphans = new FinalizationRegistry((id) => { try { op_k_wfetch_close(id); } catch {} });

  async function fetch(input, init) {
    // Stateful Actor: refuse inside transactionSync before the body is read (the native op re-checks).
    core.ops.op_k_do_depth_check?.();
    const req = new Request(input, init);
    const signal = req.signal;
    if (signal && signal.aborted) throw signal.reason;
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    let body = new Uint8Array(0);
    if (hasBody) {
      // Observe the abort while the request body is still being read, and cancel that read.
      // Read the upload through an explicit reader so an abort can cancel it (a stream locked by arrayBuffer() cannot be).
      const reader = req.body ? req.body.getReader() : null;
      let onBodyAbort;
      try {
        if (reader) {
          const chunks = [];
          let total = 0;
          const aborting = signal ? new Promise((_, reject) => {
            onBodyAbort = () => { reader.cancel(signal.reason).catch(() => {}); reject(signal.reason); };
            signal.addEventListener("abort", onBodyAbort, { once: true });
          }) : null;
          for (;;) {
            const step = await (aborting ? Promise.race([reader.read(), aborting]) : reader.read());
            if (step.done) break;
            chunks.push(step.value);
            total += step.value.length;
          }
          body = new Uint8Array(total);
          let at = 0;
          for (const chunk of chunks) { body.set(chunk, at); at += chunk.length; }
        }
      } finally {
        if (signal && onBodyAbort) signal.removeEventListener("abort", onBodyAbort);
        try { reader?.releaseLock(); } catch {}
      }
    }
    if (signal && signal.aborted) throw signal.reason;
    const headers = [];
    req.headers.forEach((v, k) => headers.push([k, v]));
    const id = ++sequence;
    // The abort cancels the request in flight and, after the head, the body read.
    let controller = null;
    const onAbort = () => {
      op_k_wfetch_abort(id);
      // Queued chunks are discarded by erroring the stream; the native body is released.
      if (controller) { try { controller.error(signal.reason); } catch {} op_k_wfetch_close(id); }
    };
    const release = () => signal && signal.removeEventListener("abort", onAbort);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    let head;
    try {
      head = await op_k_wfetch(req.method, req.url, headers, body, req.redirect, id);
    } catch (error) {
      release();
      if (signal && signal.aborted) throw signal.reason;
      throw error;
    }
    // An abort between the native head and the stream's controller: nothing will observe it later.
    if (signal && signal.aborted) {
      release();
      op_k_wfetch_close(id);
      throw signal.reason;
    }
    let bytes = null;
    let source = null;
    if (NULL_BODY.has(head.status)) {
      release();
      op_k_wfetch_close(id);
    } else {
      source = {
        start(c) { controller = c; },
        async pull(controller) {
          let chunk;
          try {
            chunk = await op_k_wfetch_read(id);
          } catch (error) {
            orphans.unregister(source);
            release();
            throw signal && signal.aborted ? signal.reason : error;
          }
          if (chunk.length === 0) {
            orphans.unregister(source);
            release();
            controller.close();
          } else controller.enqueue(chunk);
        },
        cancel() {
          orphans.unregister(source);
          release();
          op_k_wfetch_abort(id);
          op_k_wfetch_close(id);
        },
      };
      // Demand-driven: no chunk is read until the consumer asks.
      bytes = new ReadableStream(source, { highWaterMark: 0 });
      orphans.register(source, id, source);
    }
    const res = new Response(bytes, { status: head.status, statusText: head.statusText, headers: head.headers });
    try { Object.defineProperty(res, "url", { value: head.url }); } catch {}
    try { Object.defineProperty(res, "redirected", { value: head.redirected }); } catch {}
    return res;
  }
  return { fetch };
})();
