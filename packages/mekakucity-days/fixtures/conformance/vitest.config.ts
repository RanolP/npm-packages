import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { katsudouPool } from "@mekakucity/days/vitest-pool";

export default defineConfig({
  test: {
    include: ["*.test.ts"],
    server: { deps: { external: [/mekakucity-actors/] } },
    pool: katsudouPool({ apps: { demo: fileURLToPath(new URL("./dist/conformance.js", import.meta.url)) } }),
  },
});
