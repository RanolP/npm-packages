import { Actor, actor, ActorRuntimeError, ActorScheduleError, action, state } from "@mekakucity/actors";
import type { Timer } from "@mekakucity/actors";
import type { ActorRuntime } from "@mekakucity/actors/runtime";
import { describe, expect } from "vitest";
import { completesBeforeTimeout, deferred } from "./helpers.js";
import { createRuntimeTestTools, type ActorRuntimeConformanceHooks } from "./runtime.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const timerSuite = (factory: () => ActorRuntime, hooks?: ActorRuntimeConformanceHooks): void => {
  const { it } = createRuntimeTestTools(factory, hooks);
  describe("@mekakucity/actors timers", () => {
  it("runs a stored timer's action with its params at its time, then clears the field", async (runtime) => {
    const fired = deferred<number>();
    @actor("verify/timers/Alarm")
    class Alarm extends Actor<Alarm, {}> {
      @state accessor ring: Timer<this, "record"> | null = null;
      @state accessor log: string[] = [];
      @action async arm(): Promise<number> {
        const ring = this.asRef.record.schedule({ after: { ms: 100 } }, "rang");
        this.ring = ring;
        return ring.at;
      }
      @action async record(value: string) {
        this.log = [...this.log, value];
        fired.resolve(Date.now());
      }
    }

    const { ref, at } = await runtime.run(async () => {
      const ref = await Actor.ofNamed(Alarm, "fires").orSpawn(() => ({}));
      return { ref, at: await ref.arm() };
    });
    expect((await fired.promise) + 5).toBeGreaterThanOrEqual(at);
    await sleep(20);
    await runtime.run(async () => {
      await Actor.refreshValues(ref);
      expect(ref.log).toEqual(["rang"]);
      expect(ref.ring).toBeNull();
    });
  });

  it("replaces a timer when its field is assigned again, and cancels it when assigned null", async (runtime) => {
    const fired = deferred();
    @actor("verify/timers/Replaced")
    class Replaced extends Actor<Replaced, {}> {
      @state accessor ring: Timer<this> | null = null;
      @state accessor other: Timer<this> | null = null;
      @state accessor log: string[] = [];
      @action async arm() {
        this.ring = this.asRef.record.schedule({ after: { ms: 30 } }, "first");
        this.other = this.asRef.record.schedule({ after: { ms: 30 } }, "cancelled");
      }
      @action async rearm() {
        this.ring = this.asRef.record.schedule({ after: { ms: 120 } }, "second");
        this.other = null;
      }
      @action async record(value: string) {
        this.log = [...this.log, value];
        fired.resolve();
      }
    }

    const ref = await runtime.run(async () => {
      const ref = await Actor.ofNamed(Replaced, "replaced").orSpawn(() => ({}));
      await ref.arm();
      await ref.rearm();
      return ref;
    });
    await completesBeforeTimeout(fired.promise);
    await sleep(100);
    await runtime.run(async () => {
      await Actor.refreshValues(ref);
      expect(ref.log).toEqual(["second"]);
    });
  });

  it("drops a timer stored by an action that rolls back", async (runtime) => {
    let ran = false;
    @actor("verify/timers/RolledBack")
    class RolledBack extends Actor<RolledBack, {}> {
      @state accessor ring: Timer<this> | null = null;
      @action async armThenFail() {
        this.ring = this.asRef.receive.schedule({ after: { ms: 0 } });
        throw new Error("rollback");
      }
      @action async receive() { ran = true; }
    }

    const ref = await runtime.run(async () => {
      const ref = await Actor.ofNamed(RolledBack, "rolled-back").orSpawn(() => ({}));
      await expect(ref.armThenFail()).rejects.toThrow("rollback");
      return ref;
    });
    await sleep(80);
    expect(ran).toBe(false);
    await runtime.run(async () => {
      await Actor.refreshValues(ref);
      expect(ref.ring).toBeNull();
    });
  });

  it("keeps the timer an action stores while its own timer runs", async (runtime) => {
    const done = deferred();
    @actor("verify/timers/Repeating")
    class Repeating extends Actor<Repeating, {}> {
      @state accessor tick: Timer<this, "count"> | null = null;
      @state accessor runs = 0;
      @action async start() { this.tick = this.asRef.count.schedule({ after: { ms: 0 } }); }
      @action async count() {
        this.runs += 1;
        if (this.runs < 3) this.tick = this.asRef.count.schedule({ after: { ms: 10 } });
        else done.resolve();
      }
    }

    const ref = await runtime.run(async () => {
      const ref = await Actor.ofNamed(Repeating, "repeating").orSpawn(() => ({}));
      await ref.start();
      return ref;
    });
    await completesBeforeTimeout(done.promise);
    await sleep(50);
    await runtime.run(async () => {
      await Actor.refreshValues(ref);
      expect(ref.runs).toBe(3);
      expect(ref.tick).toBeNull();
    });
  });

  it("runs a timer due in the past promptly and leaves a far-future one pending", async (runtime) => {
    const fired = deferred();
    let farRan = false;
    @actor("verify/timers/PastAndFuture")
    class PastAndFuture extends Actor<PastAndFuture, {}> {
      @state accessor past: Timer<this> | null = null;
      @state accessor far: Timer<this> | null = null;
      @action async arm() {
        this.past = this.asRef.receive.schedule({ at: new Date(0) });
        this.far = this.asRef.farReceive.schedule({ after: { ms: 30 * 24 * 60 * 60 * 1000 } });
      }
      @action async receive() { fired.resolve(); }
      @action async farReceive() { farRan = true; }
    }

    await runtime.run(async () => (await Actor.ofNamed(PastAndFuture, "past-and-future").orSpawn(() => ({}))).arm());
    await completesBeforeTimeout(fired.promise);
    expect(farRan).toBe(false);
  });

  it("retries a timer whose action fails, counting attempts, and stops once it succeeds", async (runtime) => {
    const done = deferred<number[]>();
    @actor("verify/timers/Flaky")
    class Flaky extends Actor<Flaky, {}> {
      @state accessor ring: Timer<this> | null = null;
      @state accessor attempts: number[] = [];
      @action async arm() { this.ring = this.asRef.receive.schedule({ after: { ms: 0 } }); }
      @action async receive() {
        const attempt = this.ring!.attempt;
        if (attempt === 0) throw new Error("first run fails");
        this.attempts = [...this.attempts, attempt];
        done.resolve(this.attempts);
      }
    }

    const ref = await runtime.run(async () => {
      const ref = await Actor.ofNamed(Flaky, "flaky").orSpawn(() => ({}));
      await ref.arm();
      return ref;
    });
    expect(await done.promise).toEqual([1]);
    await sleep(20);
    await runtime.run(async () => {
      await Actor.refreshValues(ref);
      expect(ref.ring).toBeNull();
    });
  });

  it("clears a timer whose action fails with a NonRetryableError instead of retrying it", async (runtime) => {
    let runs = 0;
    const ran = deferred<void>();
    @actor("verify/timers/Doomed")
    class Doomed extends Actor<Doomed, {}> {
      @state accessor ring: Timer<this> | null = null;
      @action async arm() { this.ring = this.asRef.receive.schedule({ after: { ms: 0 } }); }
      @action async receive() {
        runs += 1;
        ran.resolve();
        throw Object.assign(new Error("cannot succeed"), { name: "NonRetryableError" });
      }
    }

    const ref = await runtime.run(async () => {
      const ref = await Actor.ofNamed(Doomed, "doomed").orSpawn(() => ({}));
      await ref.arm();
      return ref;
    });
    await completesBeforeTimeout(ran.promise);
    await sleep(20);
    await runtime.run(async () => {
      await Actor.refreshValues(ref);
      expect(ref.ring).toBeNull();
    });
    expect(runs).toBe(1);
  });

  it("rejects an action that made a timer without storing it in a top-level state field", async (runtime) => {
    @actor("verify/timers/Forgotten")
    class Forgotten extends Actor<Forgotten, {}> {
      @state accessor nested: { ring: Timer<Forgotten> | null } = { ring: null };
      @action async forget() { this.asRef.receive.schedule({ after: { ms: 0 } }); }
      @action async nest() { this.nested = { ring: this.asRef.receive.schedule({ after: { ms: 0 } }) }; }
      @action async receive() {}
    }

    await runtime.run(async () => {
      const ref = await Actor.ofNamed(Forgotten, "forgotten").orSpawn(() => ({}));
      await expect(ref.forget()).rejects.toBeInstanceOf(ActorRuntimeError);
      await expect(ref.nest()).rejects.toBeInstanceOf(ActorRuntimeError);
      expect(ref.nested).toEqual({ ring: null });
    });
  });

  it("rejects invalid schedule options when the timer is made", async (runtime) => {
    @actor("verify/timers/Validated")
    class Validated extends Actor<Validated, {}> {
      @action async make(options: unknown) {
        const schedule = this.asRef.receive.schedule as (options: unknown) => unknown;
        try {
          schedule(options);
        } catch (error) {
          return error instanceof ActorScheduleError;
        }
        return false;
      }
      @action async receive() {}
    }

    await runtime.run(async () => {
      const ref = await Actor.ofNamed(Validated, "validated").orSpawn(() => ({}));
      for (const options of [
        { after: { ms: -1 } },
        { after: { ms: Number.NaN } },
        { after: { ms: 8_640_000_000_000_001 } },
        { at: new Date(Number.NaN) },
        {},
        { after: { ms: 1 }, at: new Date() },
      ]) {
        expect(await ref.make(options)).toBe(true);
      }
    });
  });
  });
};
