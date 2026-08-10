import { expect, test } from "@playwright/test";

test("serves the browser workspace", async ({ page }) => {
  await page.goto("/");

  await expect(page).toHaveTitle("browser.nvim");
  await expect(page.getByRole("heading", { name: "browser.nvim" })).toHaveAccessibleName("browser.nvim");
  await expect(page.locator("html")).toHaveAttribute("data-browser-nvim", "ready");
});
