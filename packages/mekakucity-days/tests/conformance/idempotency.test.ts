import { ActorIdempotencyKeyError, ActorReentrancyError, ActorRuntime } from "@mekakucity/actors";
import { expect } from "vitest";
import { test } from "./days.js";
import { Forwarder, Ledger } from "./actors.js";

const rt = () => ActorRuntime.current("conformance");
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("answers a repeated key with the first run's result without running the action again", async () => {
  const ledger = await rt().spawn(Ledger, {}, "l");
  expect(await ledger.add.runIdempotently({ key: "a" }, 2)).toBe(2);
  expect(await ledger.add(10)).toBe(12);
  expect(await ledger.add.runIdempotently({ key: "a" }, 2)).toBe(2);
  expect(await ledger.add.runIdempotently({ key: "b" }, 2)).toBe(14);
  expect(await ledger.read()).toEqual({ total: 14, runs: 3 });
});

test("answers concurrent calls with the same key from one run", async () => {
  const ledger = await rt().spawn(Ledger, {}, "l");
  const answers = await Promise.all([ledger.add.runIdempotently({ key: "a" }, 3), ledger.add.runIdempotently({ key: "a" }, 3)]);
  expect(answers).toEqual([3, 3]);
  expect(await ledger.read()).toEqual({ total: 3, runs: 1 });
});

test("scopes a key to its action and its actor", async () => {
  const ledger = await rt().spawn(Ledger, {}, "l");
  const other = await rt().spawn(Ledger, {}, "other");
  expect(await ledger.add.runIdempotently({ key: "a" }, 5)).toBe(5);
  expect(await ledger.subtract.runIdempotently({ key: "a" }, 1)).toBe(4);
  expect(await other.add.runIdempotently({ key: "a" }, 5)).toBe(5);
  expect(await ledger.read()).toEqual({ total: 4, runs: 2 });
  expect(await other.read()).toEqual({ total: 5, runs: 1 });
});

test("rejects a repeated key with other arguments, and leaves the state alone", async () => {
  const ledger = await rt().spawn(Ledger, {}, "l");
  await ledger.add.runIdempotently({ key: "a" }, 1);
  await expect(ledger.add.runIdempotently({ key: "a" }, 2)).rejects.toBeInstanceOf(ActorIdempotencyKeyError);
  expect(await ledger.read()).toEqual({ total: 1, runs: 1 });
});

test("keeps nothing for a run that threw, so the next call with the key runs", async () => {
  const ledger = await rt().spawn(Ledger, {}, "l");
  await ledger.setLimit(1);
  await expect(ledger.add.runIdempotently({ key: "a" }, 2)).rejects.toThrow("over the limit");
  expect(await ledger.read()).toEqual({ total: 0, runs: 0 });
  await ledger.setLimit(10);
  expect(await ledger.add.runIdempotently({ key: "a" }, 2)).toBe(2);
  expect(await ledger.add.runIdempotently({ key: "a" }, 2)).toBe(2);
  expect(await ledger.read()).toEqual({ total: 2, runs: 1 });
});

test("runs the action again once the key's window ended", async () => {
  const ledger = await rt().spawn(Ledger, {}, "l");
  expect(await ledger.add.runIdempotently({ key: "a", windowMs: 50 }, 1)).toBe(1);
  expect(await ledger.add.runIdempotently({ key: "a", windowMs: 50 }, 1)).toBe(1);
  await sleep(80);
  expect(await ledger.add.runIdempotently({ key: "a", windowMs: 50 }, 1)).toBe(2);
  expect(await ledger.read()).toEqual({ total: 2, runs: 2 });
});

test("answers a repeated key called from inside another actor's action", async () => {
  const ledger = await rt().spawn(Ledger, {}, "l");
  const forwarder = await rt().spawn(Forwarder, {}, "f");
  expect(await forwarder.forward(ledger, "a", 4)).toBe(4);
  expect(await forwarder.forward(ledger, "a", 4)).toBe(4);
  expect(await ledger.add.runIdempotently({ key: "a" }, 4)).toBe(4);
  expect(await ledger.read()).toEqual({ total: 4, runs: 1 });
});

test("refuses an actor's idempotent call to its own action", async () => {
  const ledger = await rt().spawn(Ledger, {}, "l");
  await expect(ledger.addThrough(ledger, 1)).rejects.toBeInstanceOf(ActorReentrancyError);
  expect(await ledger.read()).toEqual({ total: 0, runs: 0 });
});
