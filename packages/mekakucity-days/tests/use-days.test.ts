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

let idle = "";
beforeAll(async () => {
  await days().spawn(Counter, { start: 100 }, "shared");
  const ref = await days().spawn(Counter, { start: 0 }, "idle");
  idle = await days().run(() => ref.isolate());
});

const idleIsolate = async () => days().run(async () => (await days().resolve(Counter, "idle"))!.isolate());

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

test("G leaves the idle actor alone", () => days().run(async () => {
  expect(await (await shared()).add(0)).toBe(100);
}));

test("H finds the idle actor in the isolate beforeAll left it in", async () => {
  expect(await idleIsolate()).toBe(idle);
});

test("I finds it in a fresh isolate, since H ran it", async () => {
  const isolate = await idleIsolate();
  expect(isolate).not.toBe(idle);
  expect(await days().run(async () => (await days().resolve(Counter, "idle"))!.evaluations())).toBe(1);
});
