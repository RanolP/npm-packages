// A Worker-style app bundle in the shape vite emits: ESM with top-level await, a dynamic
// chunk import, Node built-ins and bindings read from `cloudflare:workers`.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { env } from "cloudflare:workers";

const { greet } = await import("./chunks/greet.js");
const requestId = new AsyncLocalStorage();

export default {
  async fetch(request, _env, ctx) {
    const url = new URL(request.url);
    return requestId.run(url.searchParams.get("id"), async () => {
      if (url.pathname === "/hello") return new Response(`${greet(env.NAME)} from ${requestId.getStore()}`);
      if (url.pathname === "/slow") {
        await new Promise((resolve) => setTimeout(resolve, Number(url.searchParams.get("ms"))));
        return Response.json({ id: requestId.getStore() });
      }
      if (url.pathname === "/digest") {
        const body = await request.text();
        return Response.json({ sha256: createHash("sha256").update(body).digest("hex"), base64url: Buffer.from(body).toString("base64url") });
      }
      if (url.pathname === "/fetch") {
        try {
          const response = await fetch(url.searchParams.get("to"), { method: "POST", headers: { "x-from": "app" }, body: "ping" });
          return Response.json({ status: response.status, url: response.url, echo: response.headers.get("x-echo"), body: await response.text() });
        } catch (error) {
          return Response.json({ error: String(error) }, { status: 502 });
        }
      }
      if (url.pathname === "/proxy") {
        const upstream = await fetch(url.searchParams.get("to"), { signal: request.signal });
        return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
      }
      if (url.pathname === "/throw") throw new Error("handler failed");
      return env.ASSETS.fetch(request);
    });
  },
};
