// App (server) tests. The Function extension has its own vitest config.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["app/**/*.test.js"],
    environment: "node",
    testTimeout: 20000,
  },
});
