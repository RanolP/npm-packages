import { WorkflowEntrypoint } from "cloudflare:workers";

class NonRetryableError extends Error {
  constructor(message) { super(message); this.name = "NonRetryableError"; }
}
const log = (env, line) => console.error("LOG " + line);

export class TestWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const env = this.env;
    const { mode, ms } = event.payload;
    log(env, "start " + event.instanceId);
    const a = await step.do("a", () => { log(env, "a-run " + event.instanceId); return { n: 41 }; });
    if (mode === "gate") {
      await step.do("b", async () => {
        while (env.GATE === "closed") await new Promise((r) => setTimeout(r, 20));
        log(env, "b-run " + event.instanceId);
        return "b";
      });
    } else if (mode === "sleep") {
      await step.sleep("nap", ms);
      log(env, "woke " + event.instanceId);
    } else if (mode === "plain") {
      let tries = 0;
      await step.do("flaky", { retries: { limit: 3, delay: 10, backoff: "constant" } }, () => {
        tries++;
        log(env, "flaky-try " + event.instanceId);
        if (tries < 3) throw new Error("transient");
        return "ok";
      });
    } else if (mode === "date") {
      const when = await step.do("when", () => ({ at: new Date(1700000000000), big: 5n, set: new Set([1, 2]) }));
      log(env, "date " + event.instanceId + " " + (when.at instanceof Date) + " " + when.at.getTime() + " " + typeof when.big + " " + when.set.size);
      while (env.GATE === "closed") await new Promise((r) => setTimeout(r, 20));
    } else if (mode === "fatal") {
      await step.do("fatal", { retries: { limit: 3, delay: 10, backoff: "constant" } }, () => {
        log(env, "fatal-try " + event.instanceId);
        throw new NonRetryableError("stop");
      });
    }
    log(env, "done " + event.instanceId + " " + a.n);
    return a.n + 1;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/ready")) return new Response("ok");
    if (url.pathname.endsWith("/start")) {
      const id = url.searchParams.get("id");
      const params = { mode: url.searchParams.get("mode"), ms: Number(url.searchParams.get("ms") ?? 0) };
      await env.WF.createBatch([{ id, params }]);
      return new Response("202", { status: 202 });
    }
    if (url.pathname.endsWith("/status")) {
      const instance = await env.WF.get(url.searchParams.get("id"));
      return Response.json(await instance.status());
    }
    return new Response("not found", { status: 404 });
  },
};
