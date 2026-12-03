import { readFileSync } from "node:fs";
import { env as moduleEnv } from "cloudflare:workers";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/fs")) {
      try { readFileSync("/unavailable"); return new Response("unexpected success", { status: 500 }); }
      catch (error) { return Response.json({ code: error.code, message: error.message }); }
    }
    if (url.pathname.endsWith("/url") || /^\/apps\/app\/?$/.test(url.pathname)) return new Response(request.url);
    if (url.pathname.endsWith("/echo")) {
      const text = await request.text();
      return new Response(text.toUpperCase(), { status: 201, headers: { "x-method": request.method, "content-type": "text/plain" } });
    }
    if (url.pathname.endsWith("/env")) {
      return Response.json({ greeting: env.GREETING, secret: env.SECRET, viaModule: moduleEnv.GREETING, number: env.COUNT });
    }
    if (url.pathname.endsWith("/defer")) {
      // Each invocation has a fresh heap, so the proof that this work outlived the response is a call to the sink the test listens on.
      ctx.waitUntil(new Promise((resolve) => setTimeout(() => { fetch(env.SINK + "/done").then(() => resolve(), () => resolve()); }, 300)));
      return new Response("accepted", { status: 202 });
    }
    if (url.pathname.includes("/assets/")) {
      const path = url.pathname.slice(url.pathname.indexOf("/assets/") + "/assets".length);
      return env.ASSETS.fetch(new Request(url.origin + path));
    }
    return new Response("not found", { status: 404 });
  },
};
