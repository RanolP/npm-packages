import { ActorRuntime } from "@mekakucity/actors";
import { beforeAll, expect, test } from "vitest";
import { Ledger } from "./ledger.js";

const ledger = async () => {
  const runtime = ActorRuntime.current("isolation test");
  return (await runtime.resolve(Ledger, "root-ledger")) ?? runtime.spawn(Ledger, {}, "root-ledger");
};

beforeAll(async () => {
  await (await ledger()).add(100);
});

test("A writes and sees base plus its own write", async () => {
  expect(await (await ledger()).add(1)).toBe(101);
});

test("B does not see A's write but sees the beforeAll write", async () => {
  expect(await (await ledger()).read()).toBe(100);
});

test.fails("C writes then fails", async () => {
  await (await ledger()).add(5);
  expect(1).toBe(2);
});

test("D still sees only base", async () => {
  expect(await (await ledger()).read()).toBe(100);
});

test.concurrent.fails("E is rejected as concurrent", () => {});
