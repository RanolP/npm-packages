import { Actor, actor, action, state } from "@mekakucity/actors";
import type { Cloneable } from "@mekakucity/actors";
import type { ActorRuntime } from "@mekakucity/actors/runtime";
import { describe, expect } from "vitest";
import { createRuntimeTestTools, type ActorRuntimeConformanceHooks } from "./runtime.js";

export const stateAndGenericsSuite = (factory: () => ActorRuntime, hooks?: ActorRuntimeConformanceHooks): void => {
  const { it } = createRuntimeTestTools(factory, hooks);
  describe("@mekakucity/actors state, getters, and generics", () => {
  it("keeps ref getters defined and current with state", async (runtime) => {
    @actor("verify/state-and-generics/GetterCounter")
    class GetterCounter extends Actor<GetterCounter, {}> {
      @state accessor count = 1;
      get doubled() { return this.count * 2; }
      get label() { return `count:${this.doubled}`; }
      @action async increment() { this.count += 1; }
    }

    await runtime.run(async () => {
      const ref = await Actor.spawn(GetterCounter, {});
      expect(ref.doubled).toBe(2);
      expect(ref.label).toBe("count:2");
      await ref.increment();
      await Actor.refreshValues(ref);
      expect(ref.doubled).toBe(4);
      expect(ref.label).toBe("count:4");
    });
  });

  it("generic actor classes work when spawned with a pinned item type", async (runtime) => {
    @actor("verify/state-and-generics/Queue")
    class Queue<T extends Cloneable> extends Actor<Queue<T>, { items: T[] }> {
      @state accessor items: T[] = this.input.items;
      @action async push(item: T) { this.items = [...this.items, item]; }
      @action async pop(): Promise<T | undefined> {
        const [item, ...remaining] = this.items;
        this.items = remaining;
        return item;
      }
    }

    await runtime.run(async () => {
      const numbers = await Actor.spawn(Queue<number>, { items: [1, 2] });
      expect(numbers.items).toEqual([1, 2]);
      expect(await numbers.pop()).toBe(1);
      await numbers.push(3);
      expect(numbers.items).toEqual([2, 3]);

      const objects = await Actor.spawn(Queue<{ id: string }>, { items: [{ id: "one" }] });
      expect(objects.items).toEqual([{ id: "one" }]);
      expect(await objects.pop()).toEqual({ id: "one" });
      await objects.push({ id: "two" });
      expect(objects.items).toEqual([{ id: "two" }]);

      const named = await Actor.ofNamed(Queue<{ id: string }>, "queue-actors")
        .orSpawn(() => ({ items: [{ id: "named" }] }));
      expect(named.items).toEqual([{ id: "named" }]);
      expect(await named.pop()).toEqual({ id: "named" });
    });
  });

  it("generic action methods keep their call-site type on refs", async (runtime) => {
    @actor("verify/state-and-generics/EchoActor")
    class EchoActor extends Actor<EchoActor, {}> {
      @action async echo<T extends Cloneable>(value: T): Promise<T> { return value; }
    }

    await runtime.run(async () => {
      const ref = await Actor.spawn(EchoActor, {});
      expect(await ref.echo(5)).toBe(5);
      expect(await ref.echo("a")).toBe("a");
    });
  });

  it("state changes by assignment only: changing a state value in place throws and keeps the state", async (runtime) => {
    @actor("verify/state-and-generics/InPlace")
    class InPlace extends Actor<InPlace, { items: string[] }> {
      @state accessor items = this.input.items;
      @state accessor tags = new Map<string, number>([["a", 1]]);
      @state accessor #hidden = { count: 0 };
      @action async pushInPlace() { this.items.push("x"); }
      @action async editNested() { (this.items as unknown as { length: number }).length = 0; }
      @action async tagInPlace() { this.tags.set("b", 2); }
      @action async hideInPlace() { this.#hidden.count += 1; }
      @action async reassign() {
        this.items = [...this.items, "y"];
        this.tags = new Map([...this.tags, ["b", 2]]);
        this.#hidden = { count: this.#hidden.count + 1 };
        return this.#hidden.count;
      }
    }

    await runtime.run(async () => {
      const ref = await Actor.spawn(InPlace, { items: ["a"] });
      await expect(ref.pushInPlace()).rejects.toThrow(TypeError);
      await expect(ref.editNested()).rejects.toThrow(TypeError);
      await expect(ref.tagInPlace()).rejects.toThrow(TypeError);
      await expect(ref.hideInPlace()).rejects.toThrow(TypeError);
      expect(await ref.reassign()).toBe(1);
      await Actor.refreshValues(ref);
      expect(ref.items).toEqual(["a", "y"]);
      expect([...ref.tags]).toEqual([["a", 1], ["b", 2]]);
    });
  });
  });
};
