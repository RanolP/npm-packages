import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { DaysRuntime } from "../src/runtime.js";
import { Start } from "./fixtures/isolate-start.js";

const start = (fixture: string) =>
  DaysRuntime.start({ entries: [fileURLToPath(new URL(`./fixtures/${fixture}`, import.meta.url))] });

test("isolates started from the snapshot have their own randomness and working timers", async () => {
  await using runtime = await start("isolate-start.ts");
  const [a, b] = [await runtime.spawn(Start, {}), await runtime.spawn(Start, {})];
  expect(await runtime.run(() => a.random())).not.toBe(await runtime.run(() => b.random()));
  expect(await runtime.run(() => a.waited(20))).toBeGreaterThanOrEqual(15);
});

test("a bundle that leaves a timer running at load still runs that timer in every isolate", async () => {
  await using runtime = await start("isolate-start-timer.ts");
  const [a, b] = [await runtime.spawn(Start, {}), await runtime.spawn(Start, {})];
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await runtime.run(() => a.ticks())).toBeGreaterThan(0);
  expect(await runtime.run(() => b.ticks())).toBeGreaterThan(0);
});
