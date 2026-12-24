// An app of `days --apps` that calls the actors of its deploy. The test bundles it into the app's index.js.
import { Actor } from "@mekakucity/actors";
import { appActorRuntime } from "../../src/app.js";
import { Ledger, SelfSender } from "../conformance/actors.js";
import { Counter } from "./counter.js";
import { Caller } from "./effects.js";

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

export default {
  async fetch(request: Request): Promise<Response> {
    const runtime = await appActorRuntime();
    const url = new URL(request.url);
    return runtime.run(async () => {
      switch (url.pathname.split("/").pop()) {
        case "add": {
          const counter = await Actor.ofNamed(Counter, "c").orSpawn(() => ({ start: 0 }));
          return json(await counter.add(Number(url.searchParams.get("by"))));
        }
        case "spin": {
          const counter = await Actor.ofNamed(Counter, "c").orSpawn(() => ({ start: 0 }));
          return counter.spin(Number(url.searchParams.get("ms"))).then(
            (count) => json({ count }),
            (error: Error) => json({ error: `${error.name}: ${error.message}` }),
          );
        }
        case "stall": {
          const counter = await Actor.ofNamed(Counter, "c").orSpawn(() => ({ start: 0 }));
          const ms = url.searchParams.get("ms");
          return counter.stall(ms === null ? undefined : Number(ms)).then(
            (count) => json({ count }),
            (error: Error) => json({ error: `${error.name}: ${error.message}` }),
          );
        }
        case "isolate": {
          // Which isolate the named counter runs in, and its count, which an isolate change keeps.
          const counter = await Actor.ofNamed(Counter, url.searchParams.get("name")!).orSpawn(() => ({ start: 0 }));
          return json({ isolate: await counter.isolate(), count: await counter.add(1) });
        }
        case "fetch": {
          const counter = await Actor.ofNamed(Counter, "c").orSpawn(() => ({ start: 0 }));
          return new Response(await counter.fetch(url.searchParams.get("to")!));
        }
        case "ledger": {
          const ledger = await Actor.ofNamed(Ledger, "l").orSpawn(() => ({}));
          const total = await ledger.add.runIdempotently({ key: url.searchParams.get("key")! }, Number(url.searchParams.get("by")));
          return json({ total, runs: (await ledger.read()).runs });
        }
        case "ring":
          await (await Actor.ofNamed(SelfSender, "s").orSpawn(() => ({}))).ringLate();
          return json(null);
        case "order":
          return json((await (await Actor.ofNamed(SelfSender, "s").orSpawn(() => ({}))).read()).order);
        case "post": {
          // A delivery that posts to `to`, so its fetch is journaled.
          const caller = await Actor.ofNamed(Caller, "caller").orSpawn(() => ({}));
          caller.postThenWait.runDetached(url.searchParams.get("to")!, 0);
          return json(null);
        }
        case "seen":
          return json(await (await Actor.ofNamed(Caller, "caller").orSpawn(() => ({}))).read());
        default:
          return new Response("Not Found", { status: 404 });
      }
    });
  },
};
