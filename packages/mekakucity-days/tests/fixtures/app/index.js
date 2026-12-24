// A Worker-style app bundle in the shape vite emits: ESM with top-level await, a dynamic
// chunk import, Node built-ins and bindings read from `cloudflare:workers`.
import { AsyncLocalStorage } from "node:async_hooks";
// Unprefixed, as packages such as OpenTelemetry import them.
import { createHash } from "crypto";
import { env } from "cloudflare:workers";

const { greet } = await import("./chunks/greet.js");
const requestId = new AsyncLocalStorage();

export default {
  async fetch(request, _env, ctx) {
    const url = new URL(request.url);
    // days passes the URL unchanged, `/apps/<name>` included.
    const path = url.pathname.replace(/^\/apps\/[^/]+/, "") || "/";
    return requestId.run(url.searchParams.get("id"), async () => {
      if (path === "/hello") return new Response(`${greet(env.NAME)} from ${requestId.getStore()}`);
      if (path === "/slow") {
        await new Promise((resolve) => setTimeout(resolve, Number(url.searchParams.get("ms"))));
        return Response.json({ id: requestId.getStore() });
      }
      if (path === "/digest") {
        const body = await request.text();
        return Response.json({ sha256: createHash("sha256").update(body).digest("hex"), base64url: Buffer.from(body).toString("base64url") });
      }
      if (path === "/echo") return new Response(request.body);
      if (path === "/fetch") {
        try {
          const response = await fetch(url.searchParams.get("to"), { method: "POST", headers: { "x-from": "app" }, body: "ping" });
          return Response.json({ status: response.status, url: response.url, echo: response.headers.get("x-echo"), body: await response.text() });
        } catch (error) {
          return Response.json({ error: String(error) }, { status: 502 });
        }
      }
      if (path === "/proxy") {
        const upstream = await fetch(url.searchParams.get("to"), { signal: request.signal });
        return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
      }
      if (path === "/sqlite") {
        const { DatabaseSync } = await import("node:sqlite");
        try {
          return Response.json(new DatabaseSync(":memory:").prepare("SELECT 1 + 1 AS two").get());
        } catch (error) {
          return Response.json({ error: error.message });
        }
      }
      if (path === "/throw") throw new Error("handler failed");
      if (path === "/hog") {
        const kept = [];
        for (;;) kept.push(new Array(100000).fill(Math.random()));
      }
      if (path === "/big") return new Response("x".repeat(Number(url.searchParams.get("mb")) << 20));
      if (path === "/buffers") {
        // Allocates `count` ArrayBuffers of `mb` MiB each, keeping them all with `keep=1`.
        const mb = Number(url.searchParams.get("mb"));
        const count = Number(url.searchParams.get("count"));
        const kept = [];
        for (let i = 0; i < count; i++) {
          const buffer = new ArrayBuffer(mb << 20);
          new Uint8Array(buffer).fill(1);
          if (url.searchParams.get("keep") === "1") kept.push(buffer);
        }
        return Response.json({ allocated: count });
      }
      if (path === "/spin") {
        const end = Date.now() + Number(url.searchParams.get("ms"));
        while (Date.now() < end);
        return new Response("spun");
      }
      if (path === "/wait") {
        // Blocks for `ms` without awaiting, and without using the CPU.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(url.searchParams.get("ms")));
        return new Response("waited");
      }
      return env.ASSETS.fetch(new URL(path, url));
    });
  },
};
