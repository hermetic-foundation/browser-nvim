import { defineConfig } from "@playwright/test";

const port = 4173;
const chromiumExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;

export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "line" : "list",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    browserName: "chromium",
    headless: true,
    launchOptions: {
      ...(chromiumExecutable === undefined ? {} : { executablePath: chromiumExecutable }),
      args: ["--no-sandbox"],
    },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "node dist/server/index.cjs",
    env: {
      BROWSER_NVIM_ARGS_JSON: JSON.stringify(["--clean", "-n", "-i", "NONE"]),
      BROWSER_NVIM_ENABLE_TEST_API: "1",
      BROWSER_NVIM_HOST: "127.0.0.1",
      BROWSER_NVIM_PORT: String(port),
    },
    reuseExistingServer: false,
    timeout: 30_000,
    url: `http://127.0.0.1:${port}/api/health`,
  },
});
