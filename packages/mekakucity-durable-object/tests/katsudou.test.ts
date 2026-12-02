import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { Actor, actor, action, state, type ActorRef } from "@mekakucity/actors";
import { actorHolder, type HolderOp } from "@mekakucity/actors/runtime";
import { afterEach, describe, expect, test } from "vitest";
import { DurableObjectActorRuntime } from "../src/index.js";
import { LockSpace } from "../src/lock.js";
import { Outbox } from "../src/outbox.js";
import { snapshots } from "../src/snapshots.js";

// Katsudou gives every invocation of a Stateful Actor a fresh heap. These tests stand in for it: a fake
// globalThis.Katsudou.lock, plus resets of the module state and the host's in-memory fields between calls.

interface FakeLockLog {
  acquired: string[];
  held: Set<string>;
}

// The real lock is scoped per (actor, key) by the runtime. A test isolate hosts every actor in one global, so the
// fake cannot tell actors apart: use `serialize: false` where one actor calls another, which would otherwise
// queue behind itself on the shared key.
// `rejectHeld` models the real lock refusing a second acquisition of a key by the heap that already holds it.
const installFakeKatsudou = ({ serialize = true, rejectHeld = false } = {}): FakeLockLog => {
  const log: FakeLockLog = { acquired: [], held: new Set() };
  const tails = new Map<string, Promise<void>>();
  (globalThis as { Katsudou?: unknown }).Katsudou = {
    async lock(key: string) {
      if (rejectHeld && log.held.has(key)) throw new Error(`Katsudou lock already held: ${key}`);
      const previous = serialize ? tails.get(key) ?? Promise.resolve() : Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      tails.set(key, previous.then(() => promise));
      await previous;
      log.acquired.push(key);
      log.held.add(key);
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          log.held.delete(key);
          resolve();
        },
      };
    },
  };
  return log;
};

afterEach(() => {
  delete (globalThis as { Katsudou?: unknown }).Katsudou;
});

@actor("katsudou/Probe")
class Probe extends Actor<Probe, {}> {
  @action async ping(): Promise<string> { return "alive"; }
  @state accessor count = 0;
  @action async hit() { this.count += 1; }
}

@actor("katsudou/Spawner")
class Spawner extends Actor<Spawner, {}> {
  @action async makeChild(): Promise<ActorRef<Probe>> { return Actor.spawn(Probe, {}); }
  @action async ping(): Promise<string> { return "spawner"; }
}

@actor("katsudou/Reader")
class Reader extends Actor<Reader, { target: ActorRef<Probe> }> {
  @state accessor target = this.input.target;
  @action async touch(): Promise<number> {
    await this.target.hit();
    return (await Actor.refreshValues(this.target)).count;
  }
  @action async read(): Promise<number> { return (this.target as unknown as { count: number }).count; }
}

@actor("katsudou/SelfHitter")
class SelfHitter extends Actor<SelfHitter, {}> {
  @state accessor count = 0;
  @action async hit() { this.count += 1; }
  @action async kick() { this.asRef.hit.runDetached(); }
}

const gateState: { gate?: Promise<void> } = {};
@actor("katsudou/GateActor")
class GateActor extends Actor<GateActor, {}> {
  @state accessor count = 0;
  @action async work() { this.count += 1; await gateState.gate; }
  @action async spawnThenFail(): Promise<void> {
    await Actor.spawn(Probe, {});
    await gateState.gate;
    throw new Error("action failed");
  }
}

const newRuntime = () => new DurableObjectActorRuntime(env.ACTOR_HOST, { scope: crypto.randomUUID() });
const stubOf = (ref: { id: string }) => env.ACTOR_HOST.get(env.ACTOR_HOST.idFromString(ref.id));
const kvGet = <T>(ref: { id: string }, key: string) =>
  runInDurableObject(stubOf(ref), (_instance, state) => state.storage.kv.get<T>(key));
const outboxSize = (ref: { id: string }) =>
  runInDurableObject(stubOf(ref), (_instance, state) => [...state.storage.kv.list({ prefix: "outbox:" })].length);
const storedKeys = (ref: { id: string }) =>
  runInDurableObject(stubOf(ref), (_instance, state) => [...state.storage.kv.list()].map(([key]) => key));
const dropHostFields = (ref: { id: string }) =>
  runInDurableObject(stubOf(ref), (_instance, state) => state.abort()).catch(() => {});
const until = async (done: () => Promise<boolean>) => {
  for (let i = 0; i < 1_000; i += 1) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("Timed out waiting for condition");
};
const bogusRelease = (): HolderOp => ({ kind: "release", target: "not-a-durable-object-id", holder: actorHolder("x") });

describe("LockSpace", () => {
  // Regression: without Katsudou the in-memory chain must still serialise work in FIFO order.
  test("runs work in FIFO order per key without Katsudou", async () => {
    const locks = new LockSpace();
    const order: number[] = [];
    await Promise.all([1, 2, 3].map((n) => locks.with("k", async () => {
      await new Promise((r) => setTimeout(r, 4 - n));
      order.push(n);
    })));
    expect(order).toEqual([1, 2, 3]);
  });

  // Regression: under Katsudou the host orders invocations with its lock, not a heap-local chain.
  test("uses Katsudou.lock when present and releases it after work, even on failure", async () => {
    const log = installFakeKatsudou();
    const locks = new LockSpace();
    await expect(locks.with("a", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(log.acquired).toEqual(["a"]);
    expect(log.held.size).toBe(0);
  });
});

describe("ActorHost under Katsudou", () => {
  // Regression: invocations took no cross-heap lock, so two heaps could interleave commits of one actor.
  test("invocations and flushes take Katsudou locks and leave none held", async () => {
    const log = installFakeKatsudou();
    const runtime = newRuntime();
    const spawner = await runtime.run(() => Actor.ofNamed(Spawner, "locks").orSpawn(() => ({})));
    await runtime.run(() => spawner.makeChild());
    await until(async () => (await outboxSize(spawner)) === 0);
    expect(log.acquired).toContain("mailbox");
    expect(log.acquired).toContain("flush");
    await until(async () => log.held.size === 0);
  });

  // Regression: the outbox lived in a heap that dies with the invocation; a call on a fresh host must deliver it.
  test("a fresh host delivers an outbox row left by a dropped heap", async () => {
    installFakeKatsudou();
    const runtime = newRuntime();
    const spawner = await runtime.run(() => Actor.ofNamed(Spawner, "fresh-heap").orSpawn(() => ({})));
    await until(async () => (await outboxSize(spawner)) === 0);
    const child = await runInDurableObject(stubOf(spawner), (_instance, state) => {
      const target = env.ACTOR_HOST.newUniqueId().toString();
      new Outbox(state.storage.kv).append([{ kind: "release", target, holder: actorHolder("filler") }]);
      return target;
    });
    expect(child).toBeTypeOf("string");
    expect(await outboxSize(spawner)).toBe(1);
    await dropHostFields(spawner);
    expect(await runtime.run(() => spawner.ping())).toBe("spawner");
    await until(async () => (await outboxSize(spawner)) === 0);
  });

  // Regression: a pending outbox row had no wake-up once its heap died; katsudou arms a backstop alarm.
  test("a pending outbox row arms a backstop alarm", async () => {
    installFakeKatsudou();
    const runtime = newRuntime();
    const spawner = await runtime.run(() => Actor.ofNamed(Spawner, "backstop").orSpawn(() => ({})));
    await runInDurableObject(stubOf(spawner), (_instance, state) => {
      new Outbox(state.storage.kv).append([bogusRelease()]);
    });
    await dropHostFields(spawner);
    await runtime.run(() => spawner.ping()).catch(() => {});
    await until(async () => (await kvGet<number>(spawner, "outbox-backstop-at")) !== undefined);
    const alarm = await runInDurableObject(stubOf(spawner), (_instance, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
  });

  // Regression: celld/workerd must stay byte-for-byte unchanged; the backstop is Katsudou-only.
  test("without Katsudou no backstop key is written", async () => {
    const runtime = newRuntime();
    const spawner = await runtime.run(() => Actor.ofNamed(Spawner, "no-backstop").orSpawn(() => ({})));
    await runInDurableObject(stubOf(spawner), (_instance, state) => {
      new Outbox(state.storage.kv).append([bogusRelease()]);
    });
    await runtime.run(() => spawner.ping()).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    expect(await kvGet(spawner, "outbox-backstop-at")).toBeUndefined();
    expect(await kvGet(spawner, "outbox-backstop-attempt")).toBeUndefined();
  });

  // Regression: a view cached in module state died with the heap; the next invocation then could not read the ref.
  test("a cached view survives a module-state reset", async () => {
    installFakeKatsudou({ serialize: false });
    const runtime = newRuntime();
    const probe = await runtime.run(() => Actor.ofNamed(Probe, "views-probe").orSpawn(() => ({})));
    const reader = await runtime.run(() => Actor.ofNamed(Reader, "views").orSpawn(() => ({ target: probe })));
    expect(await runtime.run(() => reader.touch())).toBe(1);
    snapshots.delete(probe.id);
    await dropHostFields(reader);
    expect(await runtime.run(() => reader.read())).toBe(1);
    expect(await storedKeys(reader)).toContain(`view:${probe.id}`);
  });

  // Regression: celld/workerd keep views in memory only and write no view rows.
  test("without Katsudou no view rows are stored", async () => {
    const runtime = newRuntime();
    const probe = await runtime.run(() => Actor.ofNamed(Probe, "views-plain-probe").orSpawn(() => ({})));
    const reader = await runtime.run(() => Actor.ofNamed(Reader, "views-plain").orSpawn(() => ({ target: probe })));
    await runtime.run(() => reader.touch());
    expect((await storedKeys(reader)).filter((key) => key.startsWith("view:"))).toEqual([]);
  });

  // Regression: two heaps could run one inbox row twice; each row now runs under its own lock and re-checks the row.
  test("a detached message runs once under its inbox lock", async () => {
    const log = installFakeKatsudou();
    const runtime = newRuntime();
    const probe = await runtime.run(() => Actor.ofNamed(Probe, "inbox").orSpawn(() => ({})));
    const message = {
      id: "message_katsudou",
      target: { type: probe.type, id: probe.id },
      action: "hit",
      args: [],
      heldIds: [],
      dueAt: Date.now(),
    };
    const origin = { sender: "sender-host", seq: 1 };
    await Promise.all([
      stubOf(probe).deliverMessage(message, origin),
      stubOf(probe).deliverMessage(message, origin),
    ]);
    await until(async () => (await runtime.run(async () => (await Actor.refreshValues(probe)).count)) >= 1);
    await new Promise((r) => setTimeout(r, 100));
    expect(await runtime.run(async () => (await Actor.refreshValues(probe)).count)).toBe(1);
    expect(log.acquired.some((key) => key.startsWith("inbox:"))).toBe(true);
  }, 30_000);

  // Regression: the inbox heap loaded its actor before waiting for the mailbox, so an owner commit made meanwhile was lost
  // (count 1, not 2). Another heap's commit is simulated by writing the stored snapshot while the mailbox is held.
  test("an inbox run reloads the actor after it gets the mailbox", async () => {
    const log = installFakeKatsudou({ serialize: true });
    const runtime = newRuntime();
    const probe = await runtime.run(() => Actor.ofNamed(Probe, "inbox-stale").orSpawn(() => ({})));
    const donor = await runtime.run(() => Actor.ofNamed(Probe, "inbox-stale-donor").orSpawn(() => ({})));
    await runtime.run(() => donor.hit());
    const committed = await runInDurableObject(stubOf(donor), (_instance, state) => state.storage.kv.get("snapshot"));
    const mailbox = await (globalThis as unknown as { Katsudou: { lock(k: string): Promise<{ release(): void }> } }).Katsudou.lock("mailbox");
    const message = {
      id: "message_stale", target: { type: probe.type, id: probe.id }, action: "hit", args: [], heldIds: [], dueAt: Date.now(),
    };
    await stubOf(probe).deliverMessage(message, { sender: "sender-host", seq: 1 });
    await until(async () => log.acquired.some((key) => key.startsWith("inbox:")));
    await new Promise((r) => setTimeout(r, 20));
    await runInDurableObject(stubOf(probe), (_instance, state) => {
      state.storage.kv.put("snapshot", committed);
      state.storage.kv.put("version", 1);
    });
    mailbox.release();
    await until(async () => (await storedKeys(probe)).every((key) => !key.startsWith("inbox:")));
    expect(await runtime.run(async () => (await Actor.refreshValues(probe)).count)).toBe(2);
  }, 30_000);

  // Regression: self-delivery ran inbox dispatch while the heap still held the mailbox; the refused acquisition was
  // treated as an action failure and the row was deleted, so the detached action never ran.
  test("a detached self-call runs after the mailbox is released", async () => {
    installFakeKatsudou({ serialize: true, rejectHeld: true });
    const runtime = newRuntime();
    const ref = await runtime.run(() => Actor.ofNamed(SelfHitter, "self-detach").orSpawn(() => ({})));
    await runtime.run(() => ref.kick());
    await until(async () => (await runtime.run(async () => (await Actor.refreshValues(ref)).count)) >= 1)
      .catch(() => {});
    expect(await runtime.run(async () => (await Actor.refreshValues(ref)).count)).toBe(1);
  }, 30_000);
  // Regression: heap A paused inside an action while heap B collected the actor; A's commit then wrote snapshot, version
  // and held refs into the emptied store, leaving orphan rows.
  test("a commit after another heap collected the actor writes nothing", async () => {
    installFakeKatsudou({ serialize: false });
    const runtime = newRuntime();
    const ref = await runtime.run(() => Actor.ofNamed(GateActor, "gate-collected").orSpawn(() => ({})));
    const gate = Promise.withResolvers<void>();
    gateState.gate = gate.promise;
    const call = runtime.run(() => ref.work());
    const settled = call.then(() => "ok", (error: unknown) => error);
    await new Promise((r) => setTimeout(r, 50));
    await runInDurableObject(stubOf(ref), (_instance, state) => { state.storage.deleteAll(); });
    gate.resolve();
    expect(await settled).toBeInstanceOf(Error);
    expect(await storedKeys(ref)).toEqual([]);
  }, 30_000);

  // Regression: a failing action releases its tx holds through #emit; after another heap collected the actor
  // those release rows must not be appended to the emptied store.
  test("a failed action's releases are not written after another heap collected the actor", async () => {
    installFakeKatsudou({ serialize: false });
    const runtime = newRuntime();
    const ref = await runtime.run(() => Actor.ofNamed(GateActor, "gate-emit").orSpawn(() => ({})));
    const gate = Promise.withResolvers<void>();
    gateState.gate = gate.promise;
    const settled = runtime.run(() => ref.spawnThenFail()).then(() => "ok", (error: unknown) => error);
    await new Promise((r) => setTimeout(r, 100));
    await runInDurableObject(stubOf(ref), (_instance, state) => { state.storage.deleteAll(); });
    gate.resolve();
    expect(await settled).toBeInstanceOf(Error);
    await new Promise((r) => setTimeout(r, 50));
    expect(await storedKeys(ref)).toEqual([]);
  }, 30_000);

  // Regression: with a recipient ack outstanding the pass sat in the flush lock with the pending row but no real alarm,
  // so a restart or heap disposal stranded the delivery.
  test("a pending outbox row has a real alarm while the flush waits for its lock", async () => {
    installFakeKatsudou({ serialize: true });
    const runtime = newRuntime();
    const spawner = await runtime.run(() => Actor.ofNamed(Spawner, "alarm-while-flushing").orSpawn(() => ({})));
    const flushLock = await (globalThis as unknown as { Katsudou: { lock(k: string): Promise<{ release(): void }> } }).Katsudou.lock("flush");
    await runInDurableObject(stubOf(spawner), (instance, state) => {
      new Outbox(state.storage.kv).append([bogusRelease()]);
    });
    await dropHostFields(spawner);
    const ping = runtime.run(() => spawner.ping()).catch(() => {});
    await until(async () => (await kvGet(spawner, "outbox-backstop-at")) !== undefined);
    const alarm = await runInDurableObject(stubOf(spawner), (_instance, state) => state.storage.getAlarm());
    flushLock.release();
    await ping;
    expect(alarm).not.toBeNull();
  }, 30_000);

  // Regression: a storage error while arming the backstop (or cleaning up after a pass) left the pass pending and its
  // waiters unsettled, plus an unhandled rejection.
  test("a storage error while arming the backstop rejects the waiting invoke instead of hanging", async () => {
    installFakeKatsudou({ serialize: false });
    const runtime = newRuntime();
    const spawner = await runtime.run(() => Actor.ofNamed(Spawner, "arm-failure").orSpawn(() => ({})));
    await runInDurableObject(stubOf(spawner), (instance, state) => {
      const through = (target: any, prop: PropertyKey, override?: unknown) => { if (override !== undefined) return override; const v = Reflect.get(target, prop); return typeof v === "function" ? v.bind(target) : v; };
      const kv = new Proxy(state.storage.kv, {
        get: (target, prop) =>
          through(target, prop, prop === "put"
            ? (key: string, value: unknown) => {
                if (key === "outbox-backstop-at") throw new Error("storage.put: database is locked");
                return target.put(key, value);
              }
            : undefined),
      });
      const storage = new Proxy(state.storage, { get: (target, prop) => through(target, prop, prop === "kv" ? kv : undefined) });
      const ctx = new Proxy(state, { get: (target, prop) => through(target, prop, prop === "storage" ? storage : undefined) });
      Object.defineProperty(instance, "ctx", { value: ctx });
    });
    const started = Date.now();
    const outcome = await runtime.run(() => spawner.makeChild().then(() => "ok", (error: unknown) => error));
    expect(outcome).toBeInstanceOf(Error);
    expect(String(outcome)).toMatch(/database is locked/);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 15_000);
});
