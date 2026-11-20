import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["./tests/setup.ts"],
    // Signature and auth tests mutate process.env; isolate them per file.
    pool: "forks",
    restoreMocks: true,
  },
});
