import "@mekakucity/actors/polyfill";
import { Actor, ActorReentrancyError, ActorRuntime, action, actor, state, type ActorDescriptor, type ActorRef } from "@mekakucity/actors";
import { createActorRuntime, createRootActorRuntime, describeActorTarget, storageDrop, storageFork, type KatsudouActorRuntime } from "../../src/index.js";

let calls = 0;

@actor("Ledger")
class Ledger extends Actor<Ledger, { initial?: number }> {
  @state accessor total = this.input.initial ?? 0;
  @state accessor entries: string[] = [];

  @action async add(value: number): Promise<number> {
    this.total += value;
    return this.total;
  }

  @action async read(): Promise<number> {
    return this.total;
  }

  @action async record(label: string, delay = 0): Promise<string[]> {
    this.entries.push(label);
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    return this.entries;
  }

  @action async hold(base: string): Promise<string[]> {
    this.entries.push("first");
    await fetch(base);
    return this.entries;
  }

  @action async fail(): Promise<never> {
    throw new Error("boom");
  }

  @action async relayUncaught(room: ActorDescriptor): Promise<number> {
    const ref = await Actor.refreshValues<Room>(room);
    return ref.read();
  }

  @action async relay(room: ActorDescriptor): Promise<string> {
    const ref = await Actor.refreshValues<Room>(room);
    try {
      await ref.read();
      throw new Error("cycle unexpectedly succeeded");
    } catch (error) {
      if (!(error instanceof ActorReentrancyError)) throw error;
      return error.name;
    }
  }

  @action async observe(room: ActorDescriptor): Promise<number> {
    const fresh = await Actor.refreshValues<Room>(room);
    this.total = fresh.count;
    return this.total;
  }
}

@actor("Room")
class Room extends Actor<Room, { initial?: number }> {
  @state accessor count = this.input.initial ?? 0;
  @state accessor ledger: ActorRef<Ledger> | null = null;

  @action async tick(): Promise<{ count: number; calls: number }> {
    calls += 1;
    this.count += 1;
    return { count: this.count, calls };
  }

  @action async read(): Promise<number> {
    return this.count;
  }

  @action async setup(key: string) {
    const runtime = ActorRuntime.current("fixture setup");
    const ledger = await runtime.spawn(Ledger, { initial: 10 }, key);
    const room = await runtime.spawn(Room, { initial: 20 }, key);
    this.ledger = ledger;
    const resolvedLedger = await runtime.resolve(Ledger, key);
    const resolvedRoom = await runtime.resolve(Room, key);
    const missing = await runtime.resolve(Ledger, `${key}-missing`);
    return { ledger, room, resolvedLedger, resolvedRoom, missing };
  }

  @action async nested(): Promise<number[]> {
    if (!this.ledger) throw new Error("setup required");
    this.count += 1;
    const first = await this.ledger.add(2);
    const second = await this.ledger.add(3);
    return [first, second, this.count];
  }

  @action async failAfterCall(): Promise<never> {
    if (!this.ledger) throw new Error("setup required");
    this.count += 100;
    await this.ledger.add(7);
    this.count += 100;
    this.ledger.add.runDetached(1000);
    await Actor.spawn(Ledger, {});
    throw new Error("caller failed after callee committed");
  }

  @action async send(after: number, fail = false, delay = 0): Promise<number> {
    if (!this.ledger) throw new Error("setup required");
    this.count += 1;
    this.ledger.observe.schedule({ after: { ms: after } }).runDetached({ type: "Room", id: "sender" });
    if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay));
    if (fail) throw new Error("discard staged send");
    return this.count;
  }

  @action async selfCall(): Promise<number> {
    const self = await ActorRuntime.current("fixture self").resolve(Room, "self");
    if (!self) throw new Error("self key required");
    return self.read();
  }

  @action async catchCalleeThrow(): Promise<string> {
    if (!this.ledger) throw new Error("setup required");
    try {
      await this.ledger.fail();
      throw new Error("callee unexpectedly succeeded");
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return error.message;
    }
  }

  @action async catchUncaughtCycle(): Promise<string> {
    if (!this.ledger) throw new Error("setup required");
    try {
      await this.ledger.relayUncaught({ type: "Room", id: "caller" });
      throw new Error("cycle unexpectedly succeeded");
    } catch (error) {
      if (!(error instanceof ActorReentrancyError)) throw error;
      return error.name;
    }
  }

  @action async cycle(): Promise<string> {
    if (!this.ledger) throw new Error("setup required");
    return this.ledger.relay({ type: "Room", id: "caller" });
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

const worker = {
  async fetch(request: Request, _env?: unknown, ctx?: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/actor")) {
      const room = await ActorRuntime.current("worker actor lookup").resolve(Room, "self");
      return Response.json(room ? await room.read() : null);
    }
    if (url.pathname.includes("/root/")) {
      const root = createRootActorRuntime();
      return root.run(async () => {
        const op = url.pathname.split("/root/")[1];
        // Storage swaps must come before any actor op of the request.
        if (op === "fork") {
          await storageFork();
          return new Response("forked");
        }
        if (op === "drop") {
          await storageDrop();
          return new Response("dropped");
        }
        if (op === "fork-after-read") {
          await root.resolve(Ledger, "root-ledger");
          await storageFork();
          return new Response("forked");
        }
        const ref = (await root.resolve(Ledger, "root-ledger")) ?? (await root.spawn(Ledger, {}, "root-ledger"));
        if (op === "add") return Response.json(await ref.add(Number(url.searchParams.get("n") ?? "1")));
        if (op === "send") {
          ref.add.runDetached(Number(url.searchParams.get("n") ?? "1"));
          return new Response("sent");
        }
        if (op === "sendlate") {
          ref.add.schedule({ after: { ms: 300 } }).runDetached(Number(url.searchParams.get("n") ?? "1"));
          return new Response("sent");
        }
        if (op === "late") {
          // After the response the root has finished, so actor ops are rejected; an awaited call that ran would move the ledger.
          ctx?.waitUntil(
            new Promise<void>((resolve) => setTimeout(resolve, 100))
              .then(() => ref.add(3))
              .catch(() => {}),
          );
          return new Response("late");
        }
        if (op === "fail") {
          ref.add.runDetached(1000);
          throw new Error("root failed");
        }
        return Response.json(await ref.read());
      });
    }
    return new Response("actor fixture worker");
  },
};

export default worker;
