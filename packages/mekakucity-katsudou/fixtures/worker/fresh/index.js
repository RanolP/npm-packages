import { DurableObject } from "cloudflare:workers";

// No top-level timers or pending work, so the bundle snapshots. Module state below is baked at 0 and every invocation
// must see it at 0 again: nothing a call does is visible to another call except through storage.
let count = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class ActorHost extends DurableObject {
  bump() { return ++count; }
  setField() { this.field = "set"; return true; }
  peekField() { return this.field ?? null; }
  async fetch() { return new Response(String(++count)); }
  async scheduleAlarm(delay) { await this.ctx.storage.setAlarm(Date.now() + delay); }
  async alarm() { console.error("LOG alarm-count " + ++count); }
  // setTimeout after the reply: the heap stays alive for it until the event loop drains or the cap hits.
  timer(label, ms) {
    setTimeout(() => console.error("LOG timer " + label), ms);
    return "scheduled";
  }
  async hold(key, ms, label) {
    console.error("LOG want " + label);
    const lock = await Katsudou.lock(key);
    console.error("LOG got " + label);
    await sleep(ms);
    console.error("LOG done " + label);
    lock.release();
    lock.release();
    return label;
  }
  async abandon(key) {
    await Katsudou.lock(key);
    console.error("LOG abandoned " + key);
    return "held";
  }
  async twice(key) {
    await Katsudou.lock(key);
    try { await Katsudou.lock(key); return "no error"; } catch (error) { return error.message; }
  }
  peer(name) { const ns = this.env.ACTOR_HOST; return ns.get(ns.idFromName(name)); }
  async callOut(other) { return await this.peer(other).callBack(this.ctx.id.name); }
  async callBack(origin) { return "via:" + await this.peer(origin).echo("pong"); }
  echo(value) { return value; }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = url.pathname.split("/").pop();
    if (route === "ready") return new Response("ready");
    if (route === "count") return new Response(String(++count));
    const ns = env.ACTOR_HOST;
    const stub = ns.get(ns.idFromName(url.searchParams.get("id") ?? "one"));
    try {
      const result = route === "stubFetch"
        ? await (await stub.fetch("https://do.internal/x")).text()
        : await stub[route](...JSON.parse(url.searchParams.get("args") ?? "[]"));
      return Response.json({ result });
    } catch (error) { return Response.json({ name: error.name, message: error.message }, { status: 409 }); }
  },
};
