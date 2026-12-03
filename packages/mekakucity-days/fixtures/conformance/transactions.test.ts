import { ActorRuntime } from "@mekakucity/actors";
import { expect, test } from "vitest";
import { Counter, Failing, Mailbox, Named, Nested, Peer, Serializable } from "./actors.js";

const rt = () => ActorRuntime.current("conformance");

test("rethrows an action failure to the caller", async () => {
  const ref = await rt().spawn(Failing, {}, "f");
  await expect(ref.fail()).rejects.toThrow("action failure");
});

test("keeps a callee commit when the caller fails afterwards", async () => {
  const callee = await rt().spawn(Counter, {}, "callee");
  const caller = await rt().spawn(Counter, { other: callee }, "caller");
  await expect(caller.setOtherStateThenFail()).rejects.toThrow("callee committed");
  expect(await callee.read()).toBe(7);
  expect(await caller.read()).toBe(0);
});

// Contract difference: an actor ref passed as an action argument reaches the action as a plain descriptor, not a ref (only refs in input, state and results are revived).
test.fails("revives an actor ref passed as an action argument", async () => {
  const callee = await rt().spawn(Counter, {}, "callee");
  const caller = await rt().spawn(Counter, {}, "caller");
  await expect(caller.setOtherThenFail(callee)).rejects.toThrow("callee committed");
  expect(await callee.read()).toBe(7);
  expect(await caller.read()).toBe(0);
});

// Contract difference: katsudou restores the caller's action-entry state (its own pre-call write is lost; the host's rollback test only keeps the callee commit), so a segment committed at a cross-actor call is not kept.
test.fails("keeps a cross-actor segment committed before the action fails", async () => {
  const peer = await rt().spawn(Peer, {}, "p");
  const c = await rt().spawn(Counter, { peer }, "c");
  await expect(c.commitThenFail()).rejects.toThrow("fail after commit");
  expect(await c.read()).toBe(1);
});

test("rolls back a nested action's cross-actor commit when the outer action fails", async () => {
  const peer = await rt().spawn(Peer, {}, "p");
  const c = await rt().spawn(Counter, { peer }, "c");
  await expect(c.run()).rejects.toThrow("abort after commit point");
  expect(await c.read()).toBe(0);
});

test("rejects non-structured-cloneable state at commit and rolls back", async () => {
  const ref = await rt().spawn(Serializable, {}, "s");
  await expect(ref.breakState()).rejects.toThrow();
  expect(await ref.read()).toBe("safe");
});

test("serializes each actor mailbox and keeps request order", async () => {
  const ref = await rt().spawn(Mailbox, {}, "m");
  const first = ref.work("first", 50);
  const second = ref.work("second", 0);
  await Promise.all([first, second]);
  expect(await ref.read()).toEqual(["start:first", "end:first", "start:second", "end:second"]);
});

test("rolls back a failed action", async () => {
  const ref = await rt().spawn(Nested, {}, "n");
  await expect(ref.fail()).rejects.toThrow("parent");
  expect(await ref.read()).toBe(0);
});

// Contract difference: a caught same-actor child failure does not roll back the child's writes (count stays 12, not 2).
test.fails("isolates a caught same-actor sub-transaction failure", async () => {
  const ref = await rt().spawn(Nested, {}, "n");
  await ref.parent();
  expect(await ref.read()).toBe(2);
});

test("named actors reuse one instance", async () => {
  const runtime = rt();
  expect(await runtime.resolve(Named, "singleton")).toBeNull();
  const first = await runtime.spawn(Named, { count: 1 }, "singleton");
  const again = await runtime.resolve(Named, "singleton");
  expect(again?.id).toBe(first.id);
  expect(await first.read()).toBe(1);
});
