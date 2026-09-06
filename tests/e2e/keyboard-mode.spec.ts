import { expect, test, type Page } from "@playwright/test";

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
  await expect(page.locator("#keyboard-indicator")).toHaveText("Browser keys enabled");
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

test("offers a clickable fallback and persists a configurable shortcut while defaulting to Neovim mode", async ({ page }) => {
  await ready(page);
  await page.locator("#keyboard-indicator").click();
  await page.getByRole("button", { name: "Enable browser keys" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-mode", "browser");
  await page.locator("#keyboard-indicator").click();
  await page.getByLabel("Toggle shortcut", { exact: true }).focus();
  await page.keyboard.press("Control+Alt+y");
  await expect(page.getByLabel("Toggle shortcut", { exact: true })).toHaveValue("Ctrl+Alt+Y");
  await page.getByRole("button", { name: "Return keys to Neovim" }).click();
  await expect(page.getByTestId("nvim-input")).toBeFocused();
  await page.keyboard.press("Control+Alt+y");
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-mode", "browser");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-session-state", "ready");
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-mode", "neovim");
  await page.keyboard.press("Control+Alt+y");
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-mode", "browser");
  await page.locator("#keyboard-indicator").click();
  await page.getByRole("button", { name: "Reset shortcut" }).click();
  await page.locator("#keyboard-indicator").click();
  await page.keyboard.press("Control+Shift+Space");
  await expect(page.locator("html")).toHaveAttribute("data-keyboard-mode", "neovim");
});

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
