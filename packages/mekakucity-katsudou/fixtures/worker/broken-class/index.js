export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.split("/").pop() === "ready") return new Response("ready");
    const stub = env.BROKEN.get(env.BROKEN.idFromName("a"));
    try { return new Response(await stub.ping()); }
    catch (e) { return new Response(String(e && e.message || e), { status: 409 }); }
  },
};
