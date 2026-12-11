import {defineConfig} from "@playwright/test";
import config from "./playwright.config";

// Cross-engine run on Playwright's Firefox build (`npx playwright install firefox`). Same tests,
// servers and settings as the default config; only the browser engine differs. Tests that drive
// Chromium-only DevTools (CDP) touch input skip themselves on other engines.
export default defineConfig({...config, use: {...config.use, browserName: "firefox", channel: undefined}});
