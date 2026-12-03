import "@mekakucity/actors/polyfill";
import { Actor, action, actor, state } from "@mekakucity/actors";
import { createActorRuntime, describeActorTarget, type KatsudouActorRuntime } from "../../src/index.js";

let calls = 0;

@actor("Counter")
class Counter extends Actor<Counter, Record<string, never>> {
  @state accessor count = 0;

  @action async increment(): Promise<number> {
    await Promise.resolve();
    void this.asRef;
    calls += 1;
    this.count += 1;
    return this.count;
  }

  @action async fail(): Promise<never> {
    this.count += 1;
    throw new Error("counter failed on purpose");
  }

  @action async moduleCalls(): Promise<number> {
    return calls;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

@actor("Replayer")
class Replayer extends Actor<Replayer, Record<string, never>> {
  @state accessor runs = 0;

  @action async record(base: string): Promise<{ t: number; r: number; b: number[] }> {
    const t = Date.now();
    const r = Math.random();
    const b = Array.from(crypto.getRandomValues(new Uint8Array(8)));
    await fetch(`${base}/post`, { method: "POST", body: JSON.stringify({ t, r, b }) });
    await sleep(1500);
    this.runs += 1;
    return { t, r, b };
  }

  @action async hold(base: string, key?: string): Promise<string> {
    const response = await fetch(`${base}/hold`, key ? { headers: { "Idempotency-Key": key } } : {});
    const text = await response.text();
    this.runs += 1;
    return text;
  }

  @action async race(base: string): Promise<string[]> {
    const order: string[] = [];
    await Promise.all(
      ["a", "b"].map(async (name) => {
        const response = await fetch(`${base}/race/${name}`);
        await response.text();
        order.push(name);
      }),
    );
    await sleep(1500);
    this.runs += 1;
    return order;
  }

  @action async nap(ms: number): Promise<number> {
    await sleep(ms);
    this.runs += 1;
    return this.runs;
  }

  @action async uuid(): Promise<string> {
    return crypto.randomUUID();
  }

  @action async uuidThenNap(base: string): Promise<string> {
    const id = crypto.randomUUID();
    await fetch(`${base}/post`, { method: "POST", body: id });
    await sleep(1500);
    return id;
  }

  @action async peek(): Promise<number> {
    return this.runs;
  }

  @action async many(base: string): Promise<number> {
    let last = 0;
    for (let index = 0; index < 1000; index += 1) last = Date.now();
    await fetch(`${base}/post`, { method: "POST", body: String(last) });
    return last;
  }
}

let runtime: KatsudouActorRuntime | undefined;

Object.assign(globalThis, {
  __katsudouDescribe: describeActorTarget,
  __katsudouCreate: (type: string, id: string, snapshot?: Uint8Array, input?: Uint8Array): void => {
    runtime = createActorRuntime(type, id, snapshot, input);
  },
  __katsudouCapture: (): Uint8Array => {
    if (!runtime) throw new Error("Katsudou actor runtime has not been created");
    return runtime.captureState();
  },
  __katsudouInvoke: (actionName: string, args: unknown[]): Promise<unknown> => {
    if (!runtime) throw new Error("Katsudou actor runtime has not been created");
    return runtime.invoke(actionName, args);
  },
});
