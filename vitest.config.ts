import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "tests/**/*.test.ts", "evals/**/*.test.ts"],
  },
  resolve: {
    alias: {
      "@steerable/core": fileURLToPath(
        new URL("./src/steerable/vendor/core/index.ts", import.meta.url),
      ),
      "@steerable/react": fileURLToPath(
        new URL("./src/steerable/vendor/react/index.ts", import.meta.url),
      ),
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
});
