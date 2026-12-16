import { ActorRuntime } from "@mekakucity/actors";
import { expect } from "vitest";
import { test } from "./days.js";
import { Echo, GetterCounter, NimGame, Queue, TodoList } from "./actors.js";

const rt = () => ActorRuntime.current("conformance");

test("keeps ref getters defined and current with state", async () => {
  const ref = await rt().spawn(GetterCounter, {}, "g");
  expect(ref.doubled).toBe(2);
  expect(ref.label).toBe("count:2");
  await ref.increment();
  expect(ref.doubled).toBe(4);
  expect(ref.label).toBe("count:4");
});

test("generic actor classes work with a pinned item type", async () => {
  const numbers = await rt().spawn(Queue<number>, { items: [1, 2] }, "numbers");
  expect(await numbers.pop()).toBe(1);
  await numbers.push(3);
  expect(await numbers.list()).toEqual([2, 3]);
  const objects = await rt().spawn(Queue<{ id: string }>, { items: [{ id: "one" }] }, "objects");
  expect(await objects.pop()).toEqual({ id: "one" });
  await objects.push({ id: "two" });
  expect(await objects.list()).toEqual([{ id: "two" }]);
});

test("generic action methods keep their call-site type", async () => {
  const ref = await rt().spawn(Echo, {}, "e");
  expect(await ref.echo(5)).toBe(5);
  expect(await ref.echo("a")).toBe("a");
});

test("private state rolls back after a failed action", async () => {
  const list = await rt().spawn(TodoList, {}, "todo");
  await list.add("kept");
  await expect(list.addThenFail("discarded")).rejects.toThrow("discard this item");
  expect(await list.items()).toEqual(["kept"]);
});

test("public and private state with the same base name do not collide", async () => {
  const list = await rt().spawn(TodoList, {}, "todo2");
  expect(await list.incrementPrivate()).toBe(1);
  expect(await list.incrementPrivate()).toBe(2);
  expect(await list.publicCount()).toBe(10);
});

test("applies field-level action replies to state and getters", async () => {
  const game = await rt().spawn(NimGame, { players: [] }, "nim");
  await game.enter("alice");
  await game.enter("bob");
  await expect(game.enter("charlie")).rejects.toThrow("game full");
  await expect(game.take("bob", 1)).rejects.toThrow("not your turn");
  await expect(game.take("alice", 0)).rejects.toThrow("invalid take");
  expect(await game.take("alice", 3)).toBe(8);
  expect(game.stonesLeft).toBe(8);
  expect(game.currentPlayer).toBe("bob");
  await expect(game.enter("charlie")).rejects.toThrow("game already started");
});

test("state changes by assignment only: an in-place change throws and leaves the state", async () => {
  const list = await rt().spawn(TodoList, {}, "todo-in-place");
  await list.add("a");
  await expect(list.addInPlace("b")).rejects.toThrow(TypeError);
  expect(await list.items()).toEqual(["a"]);
});
