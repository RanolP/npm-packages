import { afterEach, expect, test, vi } from "vitest";
import { greetLater } from "./greeting.js";

afterEach(() => vi.useRealTimers());

test("fake timers drive setTimeout and Date in the code under test", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  const greeting = greetLater(60_000);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await greeting).toBe("hello, days at 2026-01-01T00:01:00.000Z");
});
