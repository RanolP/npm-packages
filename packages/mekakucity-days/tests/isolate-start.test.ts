import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { DaysRuntime } from "../src/runtime.js";
import { Builtins } from "./fixtures/builtins.js";
import { Start } from "./fixtures/isolate-start.js";

const start = (fixture: string, env?: Record<string, string>) =>
  DaysRuntime.start({ entries: [fileURLToPath(new URL(`./fixtures/${fixture}`, import.meta.url))], env });

test("every isolate has its own randomness and working timers", async () => {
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

test("an actor isolate has the web APIs and Node built-ins of an app isolate", async () => {
  await using runtime = await start("builtins.ts");
  const actor = await runtime.spawn(Builtins, {});
  expect(await runtime.run(() => actor.probe())).toEqual({
    base64: "aGk=", sha256: "ca978112", heard: "ok", env: "object", text: "body", url: "https://example.com/p",
    store: "kept", path: "/b", stream: "xy", util: "{ a: 1 } x! function",
    unavailable: "node:fs.promises.readFile is not available in days isolates",
  });
});

test("the runtime's env is the actors' process.env, and without one they see none", async () => {
  {
    await using runtime = await start("builtins.ts", { DAYS_TEST_SETTING: "from the runtime" });
    const actor = await runtime.spawn(Builtins, {});
    expect(await runtime.run(() => actor.env("DAYS_TEST_SETTING"))).toBe("from the runtime");
  }
  await using runtime = await start("builtins.ts");
  const actor = await runtime.spawn(Builtins, {});
  expect(await runtime.run(() => actor.env("DAYS_TEST_SETTING"))).toBeNull();
});
