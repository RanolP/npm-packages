import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
// @ts-expect-error: vite resolves `?raw` imports
import raw from "./data/fixture.txt?raw";

test("imports a file with ?raw", () => {
  expect(raw).toBe("fixture text\n");
});

test("reads a file with node:fs/promises", async () => {
  await expect(readFile(new URL("./data/fixture.txt", import.meta.url), "utf8")).resolves.toBe("fixture text\n");
});

test("names the alternatives to a synchronous read", () => {
  expect(() => readFileSync(new URL("./data/fixture.txt", import.meta.url), "utf8")).toThrow(/`\?raw` or read it with node:fs\/promises/);
});
