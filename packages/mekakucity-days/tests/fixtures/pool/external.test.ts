import { expect, test } from "vitest";
// @ts-expect-error: a fixture without types
import { events, increment } from "./external/counter.cjs";
// @ts-expect-error: a fixture without types
import labelName, { label } from "./external/label.mjs";

test("runs CommonJS and ES modules that vitest leaves outside its module graph", () => {
  const seen: number[] = [];
  events.on("count", (count: number) => seen.push(count));
  expect(label(increment())).toBe("count 1");
  expect(labelName).toBe("label");
  expect(seen).toEqual([1]);
});
