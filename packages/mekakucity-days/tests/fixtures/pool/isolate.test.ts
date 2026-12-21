import { expect, test } from "vitest";

test("runs in a days app isolate", () => {
  expect(typeof (globalThis as { __daysApp?: unknown }).__daysApp).toBe("object");
});

test("has only the Node built-ins of a days isolate", async () => {
  await expect(import("node:crypto")).resolves.toHaveProperty("createHash");
  await expect(import("node:child_process")).rejects.toThrow();
});

test("has the process.env vitest gives its workers", () => {
  expect(process.env.VITEST).toBe("true");
});

test("imports the package root, whose bundler loads only when it runs", async () => {
  await expect(import("../../../src/index.js")).resolves.toHaveProperty("DaysRuntime");
});
