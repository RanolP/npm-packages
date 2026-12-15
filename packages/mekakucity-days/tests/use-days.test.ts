import { fileURLToPath } from "node:url";
import { beforeAll, expect, test } from "vitest";
import { useDays } from "../src/vitest.js";
import { Counter } from "./fixtures/counter.js";

const days = useDays({ entry: fileURLToPath(new URL("./fixtures/counter.ts", import.meta.url)) });

const shared = async () => {
  const ref = await days().resolve(Counter, "shared");
  if (!ref) throw new Error("the beforeAll actor is missing");
  return ref;
};

beforeAll(() => days().spawn(Counter, { start: 100 }, "shared"));

test("A writes and sees the base state plus its own write", () => days().run(async () => {
  expect(await (await shared()).add(1)).toBe(101);
}));

test("B does not see A's write", () => days().run(async () => {
  expect(await (await shared()).add(0)).toBe(100);
}));

test.fails("C writes, then fails", () => days().run(async () => {
  await (await shared()).add(5);
  expect(1).toBe(2);
}));

test("D does not see the write of the failed test", () => days().run(async () => {
  expect(await (await shared()).add(0)).toBe(100);
}));

test("E's spawn is gone for later tests", () => days().run(async () => {
  await days().spawn(Counter, { start: 0 }, "spawned-in-e");
  expect(await days().resolve(Counter, "spawned-in-e")).not.toBeNull();
}));

test("F cannot resolve E's spawn", () => days().run(async () => {
  expect(await days().resolve(Counter, "spawned-in-e")).toBeNull();
}));
