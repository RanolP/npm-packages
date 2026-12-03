import { ActorKilledError, ActorResultSerializationError, ActorRuntime } from "@mekakucity/actors";
import { expect, test } from "vitest";
import { Keeper, Peer, RefHolder, ResultActor } from "./actors.js";

const rt = () => ActorRuntime.current("conformance");

test("keeps a ref dropped at a commit point alive when the action rolls back", async () => {
  const boundary = await rt().spawn(Peer, {}, "b");
  const child = await rt().spawn(Peer, {}, "c");
  const holder = await rt().spawn(RefHolder, { boundary, child }, "h");
  await expect(holder.dropThenFail()).rejects.toThrow("rollback after drop");
  expect(await holder.childId()).toBe(child.id);
  expect(await holder.pingChild()).toBe("pong");
});

test("lets a ref taken out of state outlive the action", async () => {
  const keeper = await rt().spawn(Keeper, {}, "k");
  await keeper.make();
  const child = await keeper.take();
  expect(await child!.ping()).toBe("pong");
});

// Contract difference: katsudou does not garbage-collect an anonymous ref returned from the top-level transaction (ping still resolves).
test.fails("kills an anonymous ref returned from the top-level transaction", async () => {
  const keeper = await rt().spawn(Keeper, {}, "k2");
  const child = await keeper.makeAnonymous();
  await expect(child.ping()).rejects.toBeInstanceOf(ActorKilledError);
});

// Contract difference: a non-cloneable result rejects with a generic ActorRuntimeError instead of ActorResultSerializationError.
test.fails("rejects non-cloneable action results and rolls back the action", async () => {
  const result = await rt().spawn(ResultActor, {}, "r");
  await expect(result.badFunction()).rejects.toBeInstanceOf(ActorResultSerializationError);
  expect(await result.read()).toBe(0);
  await expect(result.badClass()).rejects.toBeInstanceOf(ActorResultSerializationError);
  await expect(result.badSymbolKey()).rejects.toBeInstanceOf(ActorResultSerializationError);
});

test("returns a structured clone of a plain-object result", async () => {
  const result = await rt().spawn(ResultActor, {}, "r2");
  expect(await result.plainObject()).toEqual({ a: 1, nested: { b: [1, 2] } });
});

test("returns a spawned child ref that can be called", async () => {
  const result = await rt().spawn(ResultActor, {}, "r3");
  const child = await result.makeChild();
  expect(await child.ping()).toBe("pong");
});
