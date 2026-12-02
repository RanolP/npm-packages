import { DurableObject } from "cloudflare:workers";

// A failed cold start must release the locks its top level took. The test rewrites THROW_UNTIL into a copy of this file:
// a heap that evaluates before that instant starts taking the "k" lock and then throws; later heaps only take it.
const THROW_UNTIL = 0;
setInterval(() => {}, 100);
// Only Stateful Actor heaps carry a lock table; the worker route heap rejects here and goes on without it.
const held = await Katsudou.lock("k").catch(() => null);
// Stateful Actor heaps only (the worker route heap has no lock table and no __kDoInit): with "k" taken, an uncaught error
// in a timer fails the module load while its top-level await is still pending.
if (held && Date.now() < THROW_UNTIL && typeof globalThis.__kDoInit === "function") {
  setTimeout(() => { throw new Error("boom after taking the lock"); }, 0);
  await new Promise(() => {});
}

export class ActorHost extends DurableObject {
  ping() { held.release(); return "pong"; }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = url.pathname.split("/").pop();
    if (route === "ready") return new Response("ready");
    const ns = env.ACTOR_HOST;
    const stub = ns.get(ns.idFromName(url.searchParams.get("id") ?? "one"));
    try {
      return Response.json({ result: await stub[route]() });
    } catch (error) { return Response.json({ name: error.name, message: error.message }, { status: 409 }); }
  },
};
