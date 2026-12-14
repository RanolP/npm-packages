import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { daysPool } from "@mekakucity/days/vitest-pool";

export default defineConfig({
  test: {
    include: ["*.test.ts"],
    server: { deps: { external: [/mekakucity-actors/] } },
    pool: daysPool({ apps: { demo: fileURLToPath(new URL("../actors/dist/actors.js", import.meta.url)) } }),
  },
});
