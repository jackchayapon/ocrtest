import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

// Scenarios that stop and restart the backend (scripts/e2e-scenarios.sh). Kept out of the default
// suite, whose testMatch never matches *.scenario.ts.
export default defineConfig({
  ...base,
  testDir: "./tests/scenarios",
  testMatch: "**/*.scenario.ts",
  timeout: 900_000,
});
