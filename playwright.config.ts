import { defineConfig } from "@playwright/test";

const port = Number(process.env.BROWSER_NVIM_E2E_PORT ?? "4173");
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("BROWSER_NVIM_E2E_PORT must be an integer between 1 and 65535");
}
const chromiumExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const webServerCommand = process.env.BROWSER_NVIM_E2E_SERVER_COMMAND ?? "node dist/server/index.cjs";
const nvimArguments =
  process.env.BROWSER_NVIM_E2E_ARGS_JSON ?? JSON.stringify(["--clean", "-n", "-i", "NONE"]);

export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: false,
  workers: 1,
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
    command: webServerCommand,
    env: {
      BROWSER_NVIM_ARGS_JSON: nvimArguments,
      BROWSER_NVIM_ENABLE_TEST_API: "1",
      BROWSER_NVIM_HOST: "127.0.0.1",
      BROWSER_NVIM_PORT: String(port),
    },
    reuseExistingServer: false,
    timeout: 30_000,
    url: `http://127.0.0.1:${port}/api/health`,
  },
});
