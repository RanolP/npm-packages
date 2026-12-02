import { DurableObject } from "cloudflare:workers";
import { readFileSync, writeFileSync } from "node:fs";

// a top-level interval cannot be snapshotted and must not stop a cold start from finishing. Copy of fixtures/worker/do
// plus this interval; the snapshot fallback test serves it.
setInterval(() => {}, 100);

export class ActorHost extends DurableObject {
  echo(value) { return value; }
  fatal() { throw new globalThis.__kValueCodec.NonRetryable("fixture fatal"); }
  put(key, value) { this.ctx.storage.kv.put(key, value); return value; }
  get(key) { return this.ctx.storage.kv.get(key) ?? null; }
  savepoint() {
    const { storage } = this.ctx;
    storage.kv.put("outside", 41);
    try {
      storage.transactionSync(() => {
        storage.kv.put("inside", 99);
        throw new Error("undo block");
      });
    } catch (error) {
      if (error.message !== "undo block") throw error;
    }
    storage.kv.put("after", 42);
    return [...storage.kv.list()];
  }
  async rejectPut() {
    this.ctx.storage.kv.put("rejected", 99);
    await new Promise((resolve) => setTimeout(resolve, 10));
    throw new Error("undo request");
  }
  async ordered(label, ms) {
    console.error("LOG start " + label);
    await new Promise((resolve) => setTimeout(resolve, ms));
    console.error("LOG end " + label);
    return label;
  }
  async asyncStorage() {
    const { storage } = this.ctx;
    await storage.put("async:b", new Map([["value", new Uint8Array([4, 5])]]));
    await storage.put("async:a", new Date(1700000000000));
    await storage.put("other", 9);
    const value = await storage.get("async:b");
    const listed = await storage.list({ prefix: "async:" });
    const ranged = await storage.list({ prefix: "async:", start: "async:a", end: "async:c", reverse: true, limit: 1 });
    const missing = await storage.get("missing");
    const single = await storage.delete("other");
    const count = await storage.delete(["async:a", "async:b", "missing"]);
    return { map: listed instanceof Map, keys: [...listed.keys()], bytes: [...value.get("value")],
      date: listed.get("async:a").getTime(), ranged: [...ranged.keys()], missing: missing === undefined,
      single, count, remaining: (await storage.list({ prefix: "async:" })).size };
  }
  async asyncReject() {
    await this.ctx.storage.put("async:rejected", 99);
    await this.ctx.storage.delete("saved");
    throw new Error("undo async storage");
  }
  async scheduleAlarm(delay) {
    await this.ctx.storage.setAlarm(Date.now() + delay);
    return this.ctx.storage.getAlarm();
  }
  async alarm() {
    const { kv } = this.ctx.storage;
    const id = this.ctx.id.toString();
    // H7/H8 (Stateful Actor): "fail" throws on the first attempt; "replace" sets a far replacement then throws, and the
    // redelivery reports what getAlarm shows before this attempt sets anything.
    const flaky = kv.get("flaky");
    if (flaky) {
      const attempt = (kv.get("attempt") ?? 0) + 1;
      kv.put("attempt", attempt);
      if (flaky === "fail" && attempt === 1) { console.error("LOG alarm-failed " + id); throw new Error("flaky"); }
      if (flaky === "replace" && attempt === 1) {
        await this.ctx.storage.setAlarm(Date.now() + 600000);
        console.error("LOG alarm-replaced " + id);
        throw new Error("flaky");
      }
      if (flaky === "replace" && attempt === 2) console.error("LOG alarm-get-redeliver " + id + " " + await this.ctx.storage.getAlarm());
    }
    // a slow handler (still awaiting I/O when the host dies) and a poison handler that fails every attempt.
    // Re-arm inside the handler; getAlarm must hide the delivered alarm until the replacement is set.
    if (kv.get("rearm")) {
      console.error("LOG alarm-get-before " + id + " " + await this.ctx.storage.getAlarm());
      await this.ctx.storage.setAlarm(Date.now() + 600000);
      console.error("LOG alarm-get-after " + id + " " + ((await this.ctx.storage.getAlarm()) !== null));
    }
    const slow = kv.get("slow");
    if (slow) { console.error("LOG alarm-start " + id); await new Promise((resolve) => setTimeout(resolve, slow)); }
    if (kv.get("poison")) {
      const tries = (kv.get("tries") ?? 0) + 1;
      kv.put("tries", tries);
      if (tries === 6) await this.ctx.storage.setAlarm(Date.now() + 300);
      if (tries <= 6) throw new Error("poison " + tries);
    }
    await this.ctx.storage.put("alarm-fired", true);
    console.error("LOG alarm " + id);
  }
  async scheduleFlakyAlarm(delay, mode) {
    this.ctx.storage.kv.put("flaky", mode);
    await this.ctx.storage.setAlarm(Date.now() + delay);
  }
  async scheduleSlowAlarm(delay, ms) {
    this.ctx.storage.kv.put("slow", ms);
    await this.ctx.storage.setAlarm(Date.now() + delay);
  }
  async scheduleRearmAlarm(delay, ms) {
    this.ctx.storage.kv.put("rearm", 1);
    this.ctx.storage.kv.put("slow", ms);
    await this.ctx.storage.setAlarm(Date.now() + delay);
  }
  async schedulePoisonAlarm(delay) {
    this.ctx.storage.kv.put("poison", 1);
    await this.ctx.storage.setAlarm(Date.now() + delay);
  }
  async alarmState() { return this.ctx.storage.getAlarm(); }
  async rejectAlarm() {
    await this.ctx.storage.setAlarm(Date.now() + 200);
    throw new Error("undo alarm");
  }
  async cancelAlarm() {
    await this.ctx.storage.setAlarm(Date.now() + 200);
    await this.ctx.storage.deleteAlarm();
    return this.ctx.storage.getAlarm();
  }
  async fetch(request) {
    const body = new Uint8Array(await request.arrayBuffer());
    if (new URL(request.url).pathname === "/reject") {
      await this.ctx.storage.put("fetch-rejected", true);
      throw new Error("undo fetch");
    }
    await this.ctx.storage.put("fetch-saved", true);
    return new Response(body, { status: 207, statusText: "Multi-Status",
      headers: { "x-do-method": request.method, "x-do-input": request.headers.get("x-input"), "x-do-path": new URL(request.url).pathname } });
  }
  async cryptoKeyCase() {
    const subtle = globalThis.crypto.subtle;
    const raw = new TextEncoder().encode("k");
    const key = await subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    try { key.usages.push("sign"); } catch {}
    try { key.algorithm.hash.name = "SHA-1"; } catch {}
    let sign = "signed";
    try { await subtle.sign("HMAC", key, new Uint8Array(1)); } catch (error) { sign = error.name; }
    let fourArgs = "imported";
    try { await subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, ["sign"]); } catch (error) { fourArgs = error.name; }
    return { sign, usages: [...key.usages], hash: key.algorithm.hash.name, fourArgs };
  }
  peer(name) { const ns = this.env.ACTOR_HOST; return ns.get(ns.idFromName(name)); }
  // Library pattern: A awaits B, and B calls back into A while A is still awaiting.
  async callOut(other) { return await this.peer(other).callBack(this.ctx.id.name); }
  async callBack(origin) { return "via:" + await this.peer(origin).echo("pong"); }
  async callHold(other, ms) { return await this.peer(other).ordered("b", ms); }
  async putThenCall(other, ms) { this.ctx.storage.kv.put("seq", 1); return await this.peer(other).ordered("b", ms); }
  async increment() {
    const n = this.ctx.storage.kv.get("n") ?? 0;
    await Promise.resolve();
    this.ctx.storage.kv.put("n", n + 1);
    return n + 1;
  }
  putThenThrow() { this.field = "mutated"; this.ctx.storage.kv.put("kept", 1); throw new Error("after put"); }
  peek() { return { field: this.field ?? null, kept: this.ctx.storage.kv.get("kept") ?? null }; }
  txThrow() {
    const { storage } = this.ctx;
    storage.kv.put("outer", 1);
    storage.transactionSync(() => { storage.kv.put("inner", 1); throw new Error("tx undo"); });
  }
  // Stateful Actor: a read that SQLite answers by rolling the transaction back must latch, so the later write is not autocommitted alone.
  readRollback() {
    const { storage } = this.ctx;
    storage.kv.put("a", 1);
    try { storage.kv.get("__rollback_on_read"); } catch {}
    storage.kv.put("b", 2);
  }
  // Stateful Actor: a POST started inside transactionSync reads its body first; it must still be refused before the block rolls back.
  async fetchInTx(url) {
    const { storage } = this.ctx;
    let call;
    try {
      storage.transactionSync(() => {
        storage.kv.put("inside", 1);
        call = fetch(url, { method: "POST", body: "payload" }).then(() => "sent", (error) => error.message);
        throw new Error("undo block");
      });
    } catch {}
    const seen = await call;
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { seen };
  }
  async fetchOut(url) { await (await fetch(url, { method: "POST", body: "payload" })).text(); return "ok"; }
  async stubFetchInTx() {
    const { storage } = this.ctx;
    let call;
    try {
      storage.transactionSync(() => {
        call = this.peer("b").fetch("https://do.internal/bytes", { method: "POST", body: "payload" }).then(() => "sent", (error) => error.message);
        throw new Error("undo block");
      });
    } catch {}
    return { seen: await call };
  }
  async failCommit() {
    this.ctx.storage.kv.put("__fail_commit", 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  later(ms) {
    const { storage, id } = this.ctx;
    this.ctx.waitUntil(new Promise((resolve) => setTimeout(async () => {
      await storage.put("waited", true);
      await storage.setAlarm(Date.now() + 100);
      console.error("LOG waited " + id.toString());
      resolve();
    }, ms)));
  }
  // Guards: a background failure (unhandled rejection, throwing timer) must not stop the event loop being polled.
  async stray() {
    Promise.reject(new Error("stray"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    return "done";
  }
  async strayTimer() {
    setTimeout(() => { throw new Error("timer throw"); }, 10);
    await new Promise((resolve) => setTimeout(resolve, 150));
    return "done";
  }
  // Guards: a thrown value that cannot be formatted must still settle the call.
  unformattable() { throw Object.create(null); }
  // Guards: egress issued after a failed COMMIT, in the same synchronous turn, must not leave the actor.
  async doubleEgress() {
    this.ctx.storage.kv.put("__fail_commit", 1);
    await Promise.allSettled([this.peer("b").ordered("first", 10), this.peer("b").ordered("second", 10)]);
    return "x";
  }
  // egress inside transactionSync must be refused without committing the outer transaction.
  async egressInTx() {
    const { storage } = this.ctx;
    let seen = "none", call;
    try {
      storage.transactionSync(() => {
        storage.kv.put("inside", 1);
        call = this.peer("b").echo(1).then(() => "sent", (error) => error.message);
        throw new Error("undo block");
      });
    } catch (error) { seen += ":" + error.message; }
    seen = (await call) + ":" + seen;
    return { seen, inside: storage.kv.get("inside") ?? null };
  }
  identity() { return { text: this.ctx.id.toString(), name: this.ctx.id.name }; }
}

export class LiveHub {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  echo(value) { return value; }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = url.pathname.split("/").pop();
    if (route === "ready") return new Response("ready");
    // allocation pressure, so the isolate collects abandoned bodies and their registry cleanup runs.
    if (route === "churn") {
      let size = 0;
      for (let i = 0; i < 400; i++) size += new Array(50000).fill(i).length;
      return new Response(String(size));
    }
    if (route === "fs") {
      try {
        if (url.searchParams.has("write")) writeFileSync("/unavailable", "value");
        else readFileSync("/unavailable");
        return new Response("unexpected success", { status: 500 }); }
      catch (error) { return Response.json({ code: error.code, message: error.message }); }
    }
    // Outbound fetch from a Stateful Actor host against a local server.
    if (route === "redirect") {
      try {
        const res = await fetch(url.searchParams.get("url"), { redirect: url.searchParams.get("mode") });
        return Response.json({ status: res.status, text: await res.text() });
      } catch (error) { return Response.json({ name: error.name, message: error.message }); }
    }
    if (route === "abort") {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("stop now")), 100);
      try { await fetch(url.searchParams.get("url"), { signal: controller.signal }); return Response.json({ name: "none" }); }
      catch (error) { return Response.json({ name: error.name, message: error.message }); }
    }
    // abort while the request body is still being read must reject at once.
    if (route === "abortbody") {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("stop now")), 100);
      const body = new ReadableStream({ pull() { return new Promise(() => {}); } });
      try { await fetch(url.searchParams.get("url"), { method: "POST", body, duplex: "half", signal: controller.signal }); return Response.json({ name: "none" }); }
      catch (error) { return Response.json({ name: error.name, message: error.message }); }
    }
    // abort after the head must error the body, even when a chunk is already queued.
    if (route === "abortafterhead") {
      const controller = new AbortController();
      const res = await fetch(url.searchParams.get("url"), { signal: controller.signal });
      await new Promise((resolve) => setTimeout(resolve, 200));
      controller.abort(new Error("stop now"));
      try { const chunk = await res.body.getReader().read(); return Response.json({ name: "none", done: chunk.done }); }
      catch (error) { return Response.json({ name: error.name, message: error.message }); }
    }
    // fetches whose bodies are never read must not hold their connections for the life of the isolate.
    if (route === "unread") {
      for (let i = 0; i < Number(url.searchParams.get("n")); i++) { await fetch(url.searchParams.get("url")); }
      return Response.json({ ok: true });
    }
    // Responses the app still holds keep their bodies readable.
    if (route === "retained") {
      const responses = await Promise.all(Array.from({ length: Number(url.searchParams.get("n")) }, () => fetch(url.searchParams.get("url"))));
      const texts = [];
      for (const res of responses) { try { texts.push(await res.text()); } catch (error) { texts.push("ERR " + error.message); } }
      return Response.json({ texts });
    }
    // a body reader outlives its Response; collection of the Response must not close the live body.
    if (route === "readerlive") {
      const reader = (await fetch(url.searchParams.get("url"))).body.getReader();
      for (let round = 0; round < 20; round++) {
        const junk = [];
        for (let i = 0; i < 200; i++) junk.push(new Array(50000).fill(i));
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      try {
        const first = await reader.read();
        return Response.json({ ok: !first.done, text: new TextDecoder().decode(first.value) });
      } catch (error) { return Response.json({ ok: false, error: error.message }); }
    }
    // aborting a fetch must cancel the upload producer, not leave it running.
    if (route === "uploadabort") {
      let pulls = 0;
      let cancelled = null;
      const body = new ReadableStream({ cancel(reason) { cancelled = String(reason); }, async pull(c) { pulls++; await new Promise((r) => setTimeout(r, 10)); c.enqueue(new Uint8Array(1)); } });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 100);
      try { await fetch(url.searchParams.get("url"), { method: "POST", body, duplex: "half", signal: ac.signal }); } catch {}
      const atAbort = pulls;
      await new Promise((r) => setTimeout(r, 300));
      return Response.json({ atAbort, later: pulls, cancelled });
    }
    if (route === "stream") {
      const res = await fetch(url.searchParams.get("url"));
      const reader = res.body.getReader();
      const first = await reader.read();
      await reader.cancel();
      return Response.json({ status: res.status, first: new TextDecoder().decode(first.value) });
    }
    const ns = url.searchParams.has("plain") ? env.LIVE_HUB : env.ACTOR_HOST;
    const id = ns.idFromName(url.searchParams.get("id") ?? "one");
    const stub = ns.get(ns.idFromString(id.toString()));
    try {
      let result;
      if (route === "echo") {
        const value = { date: new Date(1700000000000), big: 7n, map: new Map([["a", 2]]), set: new Set([3]), bytes: new Uint8Array([4, 5]) };
        const out = await stub.echo(value);
        result = { date: out.date.getTime(), big: String(out.big), map: [...out.map], set: [...out.set], bytes: [...out.bytes] };
      } else if (route === "scheduleAlarm") result = await stub.scheduleAlarm(Number(url.searchParams.get("delay") ?? 100));
      else if (route === "stubFetch") {
        const response = await stub.fetch("https://do.internal/bytes", { method: "POST", headers: { "x-input": "fixture" }, body: new Uint8Array([0, 127, 128, 255]) });
        const copy = await stub.fetch(new Request("https://do.internal/copy", { method: "PUT", headers: { "x-input": "request" }, body: "request body" }));
        result = { status: response.status, statusText: response.statusText, method: response.headers.get("x-do-method"),
          header: response.headers.get("x-do-input"), path: response.headers.get("x-do-path"), bytes: [...new Uint8Array(await response.arrayBuffer())],
          copy: { method: copy.headers.get("x-do-method"), header: copy.headers.get("x-do-input"), body: await copy.text() } };
      } else if (route === "rejectFetch") result = await stub.fetch("https://do.internal/reject");
      else if (route === "put") result = await stub.put("saved", 42);
      else if (route === "get") result = await stub.get(url.searchParams.get("key") ?? "saved");
      else if (route === "order") result = await stub.ordered(url.searchParams.get("label"), Number(url.searchParams.get("ms")));
      else result = await stub[route](...JSON.parse(url.searchParams.get("args") ?? "[]"));
      return Response.json({ result });
    } catch (error) { return Response.json({ name: error.name, message: error.message }, { status: 409 }); }
  },
};
