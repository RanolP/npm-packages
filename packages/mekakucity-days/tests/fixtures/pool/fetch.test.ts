import { afterEach, expect, test, vi } from "vitest";
import { fetchGreeting } from "./greeting.js";

afterEach(() => vi.unstubAllGlobals());

test("vi.stubGlobal replaces the fetch of the code under test", async () => {
  const fetch = vi.fn(async () => new Response("stubbed"));
  vi.stubGlobal("fetch", fetch);
  expect(await fetchGreeting()).toBe("stubbed");
  expect(fetch).toHaveBeenCalledWith("https://example.com/greeting");
});
