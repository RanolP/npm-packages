import { defineConfig } from "vitest/config";
import { daysPool } from "../../../src/vitest-pool.js";

export default defineConfig({
  test: {
    pool: daysPool(),
    // External modules resolve with it, as with `node --conditions`.
    execArgv: ["--conditions=react-server"],
    // Stands in for packages in node_modules, which vitest runs outside its module graph.
    server: { deps: { external: [/\/external\//] } },
  },
});
