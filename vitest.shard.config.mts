import { defineConfig } from "vitest/config";
import base from "./vitest.config.mjs";

// A shard only covers part of the suite. Its blob retains the coverage map,
// including untested source files. CI merges all blobs with the original config
// before applying the unchanged thresholds and page coverage gate.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    // Windows already runs four shards on separate machines. Within each shard,
    // serialize files so large SQLite fixtures do not starve PDF/OCR subprocesses.
    maxWorkers: process.platform === "win32" ? 1 : base.test?.maxWorkers,
    coverage: {
      ...base.test?.coverage,
      reporter: [],
      thresholds: undefined,
    },
  },
});
