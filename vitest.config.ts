import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      reporter: ["text", "json-summary"],
    },
    include: ["client/**/*.test.ts", "server/**/*.test.ts", "shared/**/*.test.ts", "launcher/**/*.test.ts"],
  },
});
