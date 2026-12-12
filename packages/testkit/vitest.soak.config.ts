import { defineConfig } from "vitest/config";
import config from "./vitest.config.js";

export default defineConfig({
  ...config,
  test: {
    ...config.test,
    maxWorkers: 2,
    include: ["../../tests/soak/**/*.test.mjs"],
    exclude: ["**/node_modules/**"],
  },
});
