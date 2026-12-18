import { expect, test } from "vitest";
import { greet } from "./greeting.js";

test("matches a snapshot file", () => {
  expect({ greeting: greet() }).toMatchSnapshot();
});

test("matches an inline snapshot", () => {
  expect(greet()).toMatchInlineSnapshot(`"hello, days"`);
});
