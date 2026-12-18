import { expect, test } from "vitest";

test("reports a failed assertion", () => {
  expect(1 + 1).toBe(3);
});
