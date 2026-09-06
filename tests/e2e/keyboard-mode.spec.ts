import { expect, test, type Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function ready(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-session-state", "ready");
}

async function command(page: Page, text: string): Promise<void> {
  await page.keyboard.press("Escape");
  await page.keyboard.press(":");
  await page.keyboard.insertText(text);
  await page.keyboard.press("Enter");
}

test("captures shortcuts by default and releases browser keys without sending them to Neovim", async ({ page }) => {
  await ready(page);
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-mode", "neovim");
  await command(page, "enew! | inoremap <C-f> CAPTURED");
  await page.keyboard.type("i");
  await page.keyboard.press("Control+f");
  const mirror = page.getByTestId("screen-reader-grid");
  await expect(mirror).toContainText("CAPTURED");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+v");
  await expect(page.getByTestId("nvim-grid")).toHaveAttribute("data-mode", "visual");
  await page.keyboard.press("Escape");
  await page.keyboard.type("A");
  await expect(page.getByTestId("nvim-grid")).toHaveAttribute("data-mode", "insert");

  await page.keyboard.press("Control+Shift+Space");
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-mode", "browser");
  await expect(page.locator("#keyboard-controls, #keyboard-indicator, button, header, footer")).toHaveCount(0);
  await expect(page.getByTestId("nvim-input")).not.toBeFocused();
  // Holding the toggle must not oscillate modes.
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent("keydown", {
    key: " ", ctrlKey: true, shiftKey: true, repeat: true, bubbles: true, cancelable: true,
  })));
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-mode", "browser");

  // An ordinary DOM field demonstrates that native input defaults are released.
  await page.evaluate(() => {
    const field = document.createElement("textarea");
    field.id = "browser-probe";
    field.style.cssText = "position:fixed;top:50%;left:10%;z-index:10";
    document.body.append(field);
    field.focus();
  });
  await page.keyboard.type("browser only");
  await expect(page.locator("#browser-probe")).toHaveValue("browser only");
  const prevented = await page.locator("#browser-probe").evaluate((field) => {
    const event = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true });
    field.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(prevented).toBe(false);
  await page.keyboard.press("Control+Shift+Space");
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-mode", "neovim");
  await expect(page.getByTestId("nvim-input")).toBeFocused();
  await page.keyboard.type("_BACK");
  await expect(mirror).toContainText("CAPTURED_BACK");
  await expect(mirror).not.toContainText("browser only");
  await page.evaluate(() => document.getElementById("browser-probe")?.remove());
});

for (const location of ["xdg", "home"] as const) {
  test(`loads the ${location} configuration with no keyboard decorations or localStorage override`, async ({ page }) => {
    const root = await mkdtemp(join(tmpdir(), "browser-nvim-config-e2e-"));
    const configHome = join(root, location === "xdg" ? "settings" : ".config");
    await mkdir(join(configHome, "browser-nvim"), { recursive: true });
    await writeFile(join(configHome, "browser-nvim", "config.json"), JSON.stringify({ keyboard: { passthroughKey: "Ctrl+Alt+Y" } }));
    const runtime = join(root, "runtime");
    const packaged = process.env.BROWSER_NVIM_E2E_SERVER_COMMAND;
    const child = spawn(packaged ?? process.execPath, packaged ? [] : ["dist/server/index.cjs"], {
      env: { ...process.env, HOME: root, XDG_CONFIG_HOME: location === "xdg" ? configHome : "",
        XDG_CONFIG_DIRS: root, BROWSER_NVIM_RUNTIME_DIR: runtime, BROWSER_NVIM_HOST: "127.0.0.1",
        BROWSER_NVIM_PORT: "0", BROWSER_NVIM_ARGS_JSON: '["--clean","-n","-i","NONE"]' },
      stdio: "ignore",
    });
    try {
      const endpointPath = join(runtime, "endpoint.json");
      await expect.poll(async () => readFile(endpointPath, "utf8").catch(() => ""), { timeout: 15_000 }).not.toBe("");
      const endpoint = JSON.parse(await readFile(endpointPath, "utf8")) as { port: number; token: string };
      await page.addInitScript(() => localStorage.setItem("browser-nvim.keyboard-toggle", "Ctrl+Alt+Z"));
      await page.goto(`http://127.0.0.1:${endpoint.port}/#token=${endpoint.token}`);
      await expect(page.locator("html")).toHaveAttribute("data-session-state", "ready");
      await expect(page.locator("#keyboard-controls, button, header, footer")).toHaveCount(0);
      await command(page, "enew! | inoremap <C-A-z> OLD_SETTING_IGNORED");
      await page.keyboard.type("i");
      await page.keyboard.press("Control+Alt+z");
      await expect(page.getByTestId("screen-reader-grid")).toContainText("OLD_SETTING_IGNORED");
      await page.keyboard.press("Control+Shift+Space");
      await expect(page.locator("html")).toHaveAttribute("data-keyboard-mode", "neovim");
      await page.keyboard.press("Control+Alt+y");
      await expect(page.locator("html")).toHaveAttribute("data-keyboard-mode", "browser");
      await page.keyboard.type("DO_NOT_FORWARD");
      await page.keyboard.press("Control+Alt+y");
      await page.keyboard.type("_BACK");
      await expect(page.getByTestId("screen-reader-grid")).toContainText("_BACK");
      await expect(page.getByTestId("screen-reader-grid")).not.toContainText("DO_NOT_FORWARD");
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("data-session-state", "ready");
      await expect(page.locator("html")).toHaveAttribute("data-keyboard-mode", "neovim");
      await page.keyboard.press("Control+Alt+y");
      await expect(page.locator("html")).toHaveAttribute("data-keyboard-mode", "browser");
    } finally {
      await page.close();
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      }
    }
  });
}

test("does not forward paste or IME events during browser mode", async ({ page }) => {
  await ready(page);
  await command(page, "enew!");
  await page.keyboard.type("iSAFE");
  await expect(page.getByTestId("screen-reader-grid")).toContainText("SAFE");
  await page.keyboard.press("Control+Shift+Space");
  await page.getByTestId("nvim-input").evaluate((input) => {
    const data = new DataTransfer();
    data.setData("text/plain", "LEAK");
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input.dispatchEvent(new CompositionEvent("compositionend", { data: "LEAK", bubbles: true }));
    input.dispatchEvent(new InputEvent("beforeinput", { data: "LEAK", inputType: "insertText", bubbles: true, cancelable: true }));
  });
  await page.keyboard.press("Control+Shift+Space");
  await page.keyboard.type("_AFTER");
  await expect(page.getByTestId("screen-reader-grid")).toContainText("SAFE_AFTER");
  await expect(page.getByTestId("screen-reader-grid")).not.toContainText("LEAK");
});
