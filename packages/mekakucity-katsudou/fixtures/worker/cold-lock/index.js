import { DurableObject } from "cloudflare:workers";

// Guards: a top-level interval forces cold heaps, and every Stateful Actor heap takes the "boot" lock at module evaluation.
// A second heap of the same actor therefore waits at its cold start for the first heap to release.
setInterval(() => {}, 100);
let held = null;
// Only Stateful Actor heaps carry a lock table; the worker route heap rejects here and goes on without it.
try { held = await Katsudou.lock("boot"); } catch {}

export class ActorHost extends DurableObject {
  // Releases the boot lock from a timer that only fires if the driver keeps polling this heap after its reply.
  slow() { setTimeout(() => held.release(), 300); return "slow"; }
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
      const result = await stub[route](...JSON.parse(url.searchParams.get("args") ?? "[]"));
      return Response.json({ result });
    } catch (error) { return Response.json({ name: error.name, message: error.message }, { status: 409 }); }
  },
};
