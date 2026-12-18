import { Actor, actor, ActorIdempotencyKeyError, action, state } from "@mekakucity/actors";
import type { ActorRef } from "@mekakucity/actors";
import type { ActorRuntime } from "@mekakucity/actors/runtime";
import { describe, expect } from "vitest";
import { createRuntimeTestTools, type ActorRuntimeConformanceHooks } from "./runtime.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const idempotencySuite = (factory: () => ActorRuntime, hooks?: ActorRuntimeConformanceHooks): void => {
  const { it } = createRuntimeTestTools(factory, hooks);

  @actor("verify/idempotency/Ledger")
  class Ledger extends Actor<Ledger, {}> {
    @state accessor total = 0;
    @state accessor runs = 0;
    @state accessor limit = Infinity;
    @action async add(amount: number): Promise<number> {
      this.runs += 1;
      this.total += amount;
      if (this.total > this.limit) throw new Error("over the limit");
      return this.total;
    }
    @action async subtract(amount: number): Promise<number> {
      this.runs += 1;
      this.total -= amount;
      return this.total;
    }
    @action async setLimit(limit: number) { this.limit = limit; }
    @action async read() { return { total: this.total, runs: this.runs }; }
  }

  @actor("verify/idempotency/Forwarder")
  class Forwarder extends Actor<Forwarder, {}> {
    @action async forward(ledger: ActorRef<Ledger>, key: string, amount: number): Promise<number> {
      return ledger.add.runIdempotently({ key }, amount);
    }
  }

  describe("@mekakucity/actors runIdempotently", () => {
  it("answers a repeated key with the first run's result without running the action again", async (runtime) => {
    await runtime.run(async () => {
      const ledger = await Actor.spawn(Ledger, {});
      expect(await ledger.add.runIdempotently({ key: "a" }, 2)).toBe(2);
      expect(await ledger.add(10)).toBe(12);
      expect(await ledger.add.runIdempotently({ key: "a" }, 2)).toBe(2);
      expect(await ledger.add.runIdempotently({ key: "b" }, 2)).toBe(14);
      expect(await ledger.read()).toEqual({ total: 14, runs: 3 });
    });
  });

  it("answers concurrent calls with the same key from one run", async (runtime) => {
    await runtime.run(async () => {
      const ledger = await Actor.spawn(Ledger, {});
      const answers = await Promise.all([
        ledger.add.runIdempotently({ key: "a" }, 3),
        ledger.add.runIdempotently({ key: "a" }, 3),
      ]);
      expect(answers).toEqual([3, 3]);
      expect(await ledger.read()).toEqual({ total: 3, runs: 1 });
    });
  });

  it("scopes a key to its action and its actor", async (runtime) => {
    await runtime.run(async () => {
      const ledger = await Actor.spawn(Ledger, {});
      const other = await Actor.spawn(Ledger, {});
      expect(await ledger.add.runIdempotently({ key: "a" }, 5)).toBe(5);
      expect(await ledger.subtract.runIdempotently({ key: "a" }, 1)).toBe(4);
      expect(await other.add.runIdempotently({ key: "a" }, 5)).toBe(5);
      expect(await ledger.read()).toEqual({ total: 4, runs: 2 });
      expect(await other.read()).toEqual({ total: 5, runs: 1 });
    });
  });

  it("rejects a repeated key with other arguments, and leaves the state alone", async (runtime) => {
    await runtime.run(async () => {
      const ledger = await Actor.spawn(Ledger, {});
      await ledger.add.runIdempotently({ key: "a" }, 1);
      await expect(ledger.add.runIdempotently({ key: "a" }, 2)).rejects.toBeInstanceOf(ActorIdempotencyKeyError);
      expect(await ledger.read()).toEqual({ total: 1, runs: 1 });
    });
  });

  it("keeps nothing for a run that threw, so the next call with the key runs", async (runtime) => {
    await runtime.run(async () => {
      const ledger = await Actor.spawn(Ledger, {});
      await ledger.setLimit(1);
      await expect(ledger.add.runIdempotently({ key: "a" }, 2)).rejects.toThrow("over the limit");
      expect(await ledger.read()).toEqual({ total: 0, runs: 0 });
      await ledger.setLimit(10);
      expect(await ledger.add.runIdempotently({ key: "a" }, 2)).toBe(2);
      expect(await ledger.add.runIdempotently({ key: "a" }, 2)).toBe(2);
      expect(await ledger.read()).toEqual({ total: 2, runs: 1 });
    });
  });

  it("runs the action again once the key's window ended", async (runtime) => {
    await runtime.run(async () => {
      const ledger = await Actor.spawn(Ledger, {});
      expect(await ledger.add.runIdempotently({ key: "a", windowMs: 50 }, 1)).toBe(1);
      expect(await ledger.add.runIdempotently({ key: "a", windowMs: 50 }, 1)).toBe(1);
      await sleep(80);
      expect(await ledger.add.runIdempotently({ key: "a", windowMs: 50 }, 1)).toBe(2);
      expect(await ledger.read()).toEqual({ total: 2, runs: 2 });
    });
  });

  it("answers a repeated key called from inside another actor's action", async (runtime) => {
    await runtime.run(async () => {
      const ledger = await Actor.spawn(Ledger, {});
      const forwarder = await Actor.spawn(Forwarder, {});
      expect(await forwarder.forward(ledger, "a", 4)).toBe(4);
      expect(await forwarder.forward(ledger, "a", 4)).toBe(4);
      expect(await ledger.add.runIdempotently({ key: "a" }, 4)).toBe(4);
      expect(await ledger.read()).toEqual({ total: 4, runs: 1 });
    });
  });
  });
};
