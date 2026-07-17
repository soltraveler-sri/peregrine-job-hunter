import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    // Private design prototypes are excluded from the public snapshot. They
    // are static handoff artifacts, not application source or a public CI gate.
    "design_handoff/**",
    "next-env.d.ts",
    "src/steerable/vendor/**",
  ]),
]);

export default eslintConfig;
