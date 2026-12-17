import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["./src/index.ts", "./src/app.ts", "./src/sqlite.ts", "./src/vitest.ts"],
  dts: { sourcemap: true },
  external: ["@mekakucity/actors", "esbuild", "vitest"],
});
