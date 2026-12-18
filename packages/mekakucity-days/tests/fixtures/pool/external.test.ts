import { expect, test } from "vitest";
// @ts-expect-error: a fixture without types
import { read } from "./external/esm-package/index.js";
// @ts-expect-error: a fixture without types
import { has } from "./external/lookup.mjs";
// @ts-expect-error: a fixture without types
import { register } from "./external/register.mjs";
// @ts-expect-error: a fixture without types
import { vitestExpect } from "./external/uses-vitest.mjs";
// @ts-expect-error: a fixture without types
import { events, increment } from "./external/counter.cjs";
// @ts-expect-error: a fixture without types
import labelName, { label } from "./external/label.mjs";
// @ts-expect-error: a fixture without types
import { ready, spawn } from "./external/spawner.cjs";

test("runs CommonJS and ES modules that vitest leaves outside its module graph", () => {
  const seen: number[] = [];
  events.on("count", (count: number) => seen.push(count));
  expect(label(increment())).toBe("count 1");
  expect(labelName).toBe("label");
  expect(seen).toEqual([1]);
});

test("fails a require of a missing built-in only when the module runs it", () => {
  expect(ready).toBe(true);
  expect(() => spawn()).toThrow();
});

test("runs a file that two external modules import once", () => {
  register("ledger");
  expect(has("ledger")).toBe(true);
});

test("gives an external module that imports vitest the instance running the test", () => {
  expect(vitestExpect).toBe(expect);
});

test("gives a default import in an ES module package that file's default export", () => {
  expect(read()).toBe("the default export");
});
