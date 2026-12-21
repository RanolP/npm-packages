import { expect, test } from "vitest";
// @ts-expect-error: a fixture without types
import { build } from "./external/conditional/entry.js";

test("resolves package exports with the conditions that execArgv adds", () => {
  expect(build).toBe("react-server");
});
