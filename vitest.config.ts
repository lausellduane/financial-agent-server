import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.spec.ts"],
    environment: "node",
    // The specs share one server and one ledger per file.
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
