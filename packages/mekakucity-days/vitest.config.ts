import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    // Test files that fixtures run with their own config, such as the days pool's.
    exclude: [...configDefaults.exclude, "tests/fixtures/**"],
  },
});
