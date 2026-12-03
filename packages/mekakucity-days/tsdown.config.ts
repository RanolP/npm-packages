import { builtinModules } from "node:module";
import { defineConfig } from "tsdown";

// Actor bundles keep node built-ins external under the node: scheme (the only form katsudou serves),
// so npm packages that import a bare "stream" or "buffer" are rewritten to "node:stream".
const bareBuiltins = new Set(builtinModules.filter((name) => !name.startsWith("_")));
const nodeScheme = {
  name: "katsudou-node-scheme",
  resolveId(id: string) {
    return bareBuiltins.has(id) ? { id: `node:${id}`, external: true } : null;
  },
};

export default defineConfig([
  {
    entry: ["./src/index.ts", "./src/vitest-pool.ts", "./src/test-entry.ts", "./src/binary.ts"],
    dts: { sourcemap: true },
    external: ["@mekakucity/actors", /^vitest(\/|$)/],
  },
  {
    entry: { counter: "./.fixture-build/fixtures/counter/index.js" },
    outDir: "./fixtures/counter/dist",
    format: "esm",
    platform: "neutral",
    target: "es2022",
    dts: false,
    sourcemap: false,
    external: [/^node:/],
    noExternal: [/@mekakucity\/actors/],
  },
  {
    entry: { actors: "./.fixture-build/fixtures/actors/index.js" },
    outDir: "./fixtures/actors/dist",
    format: "esm",
    platform: "neutral",
    target: "es2022",
    dts: false,
    sourcemap: false,
    external: [/^node:/],
    noExternal: [/@mekakucity\/actors/],
  },
  {
    entry: { conformance: "./.fixture-build/fixtures/conformance/index.js" },
    outDir: "./fixtures/conformance/dist",
    format: "esm",
    platform: "neutral",
    target: "es2022",
    dts: false,
    sourcemap: false,
    external: [/^node:/],
    noExternal: [/@mekakucity\/actors/],
  },
  {
    entry: { node: "./.fixture-build/fixtures/node/index.js" },
    outDir: "./fixtures/node/dist",
    format: "esm",
    platform: "neutral",
    target: "es2022",
    dts: false,
    sourcemap: false,
    external: [/^node:/],
    noExternal: [/@mekakucity\/actors/],
    plugins: [nodeScheme],
  },
  {
    entry: { external: "./.fixture-build/fixtures/external/index.js" },
    outDir: "./fixtures/external/dist",
    format: "esm",
    platform: "neutral",
    target: "es2022",
    dts: false,
    sourcemap: false,
    external: [/^node:/, "usearch"],
    noExternal: [/@mekakucity\/actors/],
    plugins: [nodeScheme],
  },
]);
