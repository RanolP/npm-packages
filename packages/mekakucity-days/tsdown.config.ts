import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["./src/index.ts", "./src/sqlite.ts", "./src/vitest.ts"],
  dts: { sourcemap: true },
  external: ["@mekakucity/actors", "esbuild", "vitest"],
});
