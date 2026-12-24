import { Actor } from "@mekakucity/actors";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { useDays } from "../../../src/vitest.js";
import { Ledger } from "./actors/ledger.js";
import { rate } from "./actors/rate.js";

vi.mock("./actors/rate.js", () => ({ rate: vi.fn(() => 1) }));

const days = useDays({ entry: "./tests/fixtures/pool/actors/ledger.ts" });

beforeAll(() => days().spawn(Ledger, { start: 100 }, "main"));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const ledger = () => Actor.ofNamed(Ledger, "main").orThrow();

test("runs actors in the test file's isolate, each test on the beforeAll state", () => days().run(async () => {
  expect(await (await ledger()).add(1)).toBe(101);
}));

test("starts the next test from the beforeAll state again", () => days().run(async () => {
  expect(await (await ledger()).add(0)).toBe(100);
}));

test("vi.mock reaches a module that an actor imports", () => days().run(async () => {
  vi.mocked(rate).mockReturnValueOnce(10);
  expect(await (await ledger()).add(2)).toBe(120);
  expect(rate).toHaveBeenCalled();
}));

test("vi.stubGlobal reaches an actor's fetch", () => days().run(async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("stubbed note")));
  expect(await (await ledger()).note()).toBe("stubbed note");
}));

test("fake timers run an actor's timer", async () => {
  vi.useFakeTimers();
  await days().run(async () => (await ledger()).addLater(5));
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => days().run(async () => expect(await (await ledger()).add(0)).toBe(105)));
});

test("an actor's result crosses the codec as a copy", () => days().run(async () => {
  const first = await (await ledger()).summary();
  first.tags.push("changed");
  expect(await (await ledger()).summary()).toEqual({ total: 100, tags: ["ledger"] });
}));

test("a detached delivery runs its action once, with the test's module state", async () => {
  vi.mocked(rate).mockClear();
  await days().run(async () => (await ledger()).addDetached(3));
  await vi.waitFor(() => days().run(async () => expect((await (await ledger()).summary()).total).toBe(103)));
  expect(rate).toHaveBeenCalledTimes(1);
});
