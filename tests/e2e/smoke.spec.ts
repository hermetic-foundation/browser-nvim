import { expect, test } from "@playwright/test";

test("serves the browser workspace", async ({ page }) => {
  await page.goto("/");

  await expect(page).toHaveTitle("browser.nvim");
  await expect(page.locator("html")).toHaveAttribute("data-browser-nvim", "ready");
  await expect(page.locator("header, footer")).toHaveCount(0);
  await expect(page.locator("#editor-frame")).toHaveCSS("width", "1280px");
  await expect(page.locator("#editor-frame")).toHaveCSS("height", "720px");
});
