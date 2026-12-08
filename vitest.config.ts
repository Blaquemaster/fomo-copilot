import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@fomo/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    // Several integration files share the base DB and cluster roles. Keep file setup/cleanup
    // sequential; the explicit two-worker race tests still run concurrent transactions.
    fileParallelism: !process.env["PHASEC_TEST_DATABASE_URL"],
    include: ["packages/**/*.test.ts", "apps/**/*.test.ts"],
  },
});
