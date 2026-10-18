import { expect, test, type Page } from "@playwright/test";

async function command(page: Page, text: string): Promise<void> {
  await page.keyboard.press("Escape");
  await page.keyboard.type(":");
  await page.keyboard.insertText(text);
  await page.keyboard.press("Enter");
}

async function colors(page: Page): Promise<{ red: number; green: number; oldBackground: number; newBackground: number }> {
  return page.getByTestId("nvim-grid").evaluate((canvas: HTMLCanvasElement) => {
    const height = Math.round(Number(canvas.dataset.physicalLineHeight));
    // Probe buffer rows, excluding the command area and separate cursor layer.
    const pixels = canvas.getContext("2d")!.getImageData(0, height * 2, 250, height * 4).data;
    const counts = { red: 0, green: 0, oldBackground: 0, newBackground: 0 };
    for (let index = 0; index < pixels.length; index += 4) {
      const r = pixels[index]!, g = pixels[index + 1]!, b = pixels[index + 2]!;
      if (r > 160 && r > g * 1.5 && r > b * 1.5) counts.red++;
      if (g > 160 && g > r * 1.5 && g > b * 1.5) counts.green++;
      if (r === 16 && g === 32 && b === 48) counts.oldBackground++;
      if (r === 48 && g === 64 && b === 80) counts.newBackground++;
    }
    return counts;
  });
}

test("refreshes cached foregrounds, backgrounds, and scrolling rows after highlight redefinition", async ({ page }, testInfo) => {
  await page.clock.install();
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-session-state", "ready");
  await command(page, "set nowrap nonumber norelativenumber laststatus=0 | enew! | call setline(1, repeat([repeat('M', 60)], 200)) | highlight CacheProbe guifg=#ff4040 guibg=#102030 gui=bold,italic | call matchadd('CacheProbe', 'M')");
  await expect.poll(async () => (await colors(page)).red).toBeGreaterThan(100);
  await expect.poll(async () => (await colors(page)).oldBackground).toBeGreaterThan(1_000);
  // Populate the scrolling atlas with the original palette.
  await page.keyboard.type("100Gzz");
  await expect(page.getByTestId("nvim-grid")).toHaveAttribute("data-scroll-state", "idle");
  await command(page, "highlight CacheProbe guifg=#40ff40 guibg=#304050 guisp=#40ff40 gui=bold,italic,underline");
  await expect.poll(async () => (await colors(page)).green).toBeGreaterThan(100);
  await expect.poll(async () => (await colors(page)).newBackground).toBeGreaterThan(1_000);
  expect((await colors(page)).red).toBe(0);
  expect((await colors(page)).oldBackground).toBe(0);
  const animations = Number(await page.getByTestId("nvim-grid").getAttribute("data-scroll-animation-count"));
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
  await page.keyboard.type("5");
  await page.keyboard.press("Control+e");
  await expect.poll(async () => Number(await page.getByTestId("nvim-grid").getAttribute("data-scroll-animation-count"))).toBeGreaterThan(animations);
  for (let frame = 0; frame < 4; frame++) {
    await page.clock.runFor(20);
    await expect(page.getByTestId("nvim-grid")).toHaveAttribute("data-scroll-state", "animating");
    const moving = await colors(page);
    expect(moving.green).toBeGreaterThan(100);
    expect(moving.newBackground).toBeGreaterThan(1_000);
    expect(moving.red).toBe(0);
    expect(moving.oldBackground).toBe(0);
  }
  await page.clock.runFor(1_200);
  await expect(page.getByTestId("nvim-grid")).toHaveAttribute("data-scroll-state", "idle");
  const afterScroll = await colors(page);
  expect(afterScroll.green).toBeGreaterThan(100);
  expect(afterScroll.newBackground).toBeGreaterThan(1_000);
  expect(afterScroll.red).toBe(0);
  expect(afterScroll.oldBackground).toBe(0);
  await page.screenshot({ path: testInfo.outputPath("palette-after-scroll.png") });
});

test("preserves text updates through cursor flushes, edits, clears, resize, and scrolling", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-session-state", "ready");
  await command(page, `enew! | call setline(1, map(range(1, 300), 'printf("cache row %03d", v:val)'))`);
  const mirror = page.getByTestId("screen-reader-grid");
  await expect(mirror).toContainText("cache row 001");
  await page.keyboard.type("jlkhiEDIT");
  await page.keyboard.press("Escape");
  await expect(mirror).toContainText("EDIT");
  await page.keyboard.type("150Gzz");
  await expect(mirror).toContainText("cache row 150");
  await page.setViewportSize({ width: 900, height: 500 });
  await expect(mirror).toContainText("cache row 150");
  await command(page, "enew!");
  await expect(mirror).not.toContainText("cache row");
  await page.keyboard.type("iFRESH_AFTER_CLEAR");
  await page.keyboard.press("Escape");
  await expect(mirror).toContainText("FRESH_AFTER_CLEAR");
});
