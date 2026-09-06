import { chromium, expect, test, type Worker } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { windowUrl } from "../../shared/window-url";

async function nativeZoom(worker: Worker, url: string, factor?: number): Promise<number> {
  return worker.evaluate(async ({ url, factor }) => {
    const api = (globalThis as unknown as { chrome: { tabs: {
      query(query: object): Promise<{ id: number; url: string }[]>;
      setZoom(id: number, factor: number): Promise<void>;
      getZoom(id: number): Promise<number>;
    } } }).chrome.tabs;
    const tab = (await api.query({})).find((tab) => tab.url === url);
    if (!tab) throw new Error("Zoom test tab not found");
    if (factor !== undefined) await api.setZoom(tab.id, factor);
    return api.getZoom(tab.id);
  }, { url, factor });
}

for (const displayScale of [1, 1.25]) {
  test(`keeps text rasterized at device resolution across native zoom at display scale ${displayScale}`, async ({ baseURL }, testInfo) => {
    const profile = await mkdtemp(join(tmpdir(), "browser-nvim-text-zoom-"));
    const extension = resolve("tests/e2e/fixtures/zoom-extension");
    const context = await chromium.launchPersistentContext(profile, {
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH === undefined ? {} : {
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      }),
      deviceScaleFactor: displayScale,
      headless: true,
      args: ["--no-sandbox", `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    try {
      await context.addInitScript(() => {
        const original = CanvasRenderingContext2D.prototype.drawImage;
        CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
          if (this.canvas.id === "nvim-grid" && args.length === 9) {
            const scale = this.getTransform();
            const x = Number(args[7]) * scale.a / Number(args[3]);
            const y = Number(args[8]) * scale.d / Number(args[4]);
            this.canvas.dataset.atlasCopies = String(Number(this.canvas.dataset.atlasCopies ?? "0") + 1);
            if (Math.abs(x - 1) > 1e-6 || Math.abs(y - 1) > 1e-6) {
              this.canvas.dataset.resampledText = JSON.stringify({ x, y });
            }
          }
          Reflect.apply(original, this, args);
        } as typeof original;
      });
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
      const page = await context.newPage();
      await page.goto(windowUrl(baseURL!));
      await expect(page.locator("html")).toHaveAttribute("data-session-state", "ready");
      await page.keyboard.type(":");
      // Keep identical screen rows even when the sandbox's fallback font is wider.
      await page.keyboard.insertText('lua vim.wo.wrap=false; vim.api.nvim_buf_set_lines(0,0,-1,false,vim.fn["repeat"]({"The quick brown fox 0123456789 | Illl WWW mmmm"},150))');
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("screen-reader-grid")).toContainText("The quick brown fox");
      for (const zoom of [0.5, 0.67, 0.8, 1, 1.1, 1.25, 1.5, 1.75, 2]) {
        await nativeZoom(worker, page.url(), zoom);
        await expect.poll(() => page.locator("#nvim-grid").evaluate((canvas: HTMLCanvasElement) => {
          const rect = canvas.getBoundingClientRect();
          const ratio = devicePixelRatio;
          return Math.abs(canvas.getContext("2d")!.getTransform().a - ratio) < 1e-6 &&
            canvas.width === Math.round(rect.width * ratio) && canvas.height === Math.round(rect.height * ratio);
        })).toBe(true);
        await page.mouse.move(200, 200);
        await page.mouse.wheel(0, 120);
        await page.keyboard.press("j");
        await expect.poll(() => page.locator("#nvim-grid").getAttribute("data-atlas-copies").then(Number)).toBeGreaterThan(0);
        await expect(page.locator("#nvim-grid")).not.toHaveAttribute("data-resampled-text");
        await expect(page.locator("#nvim-grid")).toHaveAttribute("data-line-scroll-state", "idle");
        await page.evaluate(() => new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }));
        const identicalRows = await page.locator("#nvim-grid").evaluate((canvas: HTMLCanvasElement) => {
          const height = Number(canvas.dataset.physicalLineHeight);
          if (Math.abs(height - Math.round(height)) > 1e-6) return false;
          const stride = Math.round(height);
          const ctx = canvas.getContext("2d")!;
          const reference = ctx.getImageData(0, stride * 3, 300, stride).data;
          for (let row = 4; row < 8; row++) {
            const candidate = ctx.getImageData(0, stride * row, 300, stride).data;
            if (candidate.some((value, index) => value !== reference[index])) return false;
          }
          return true;
        });
        await page.screenshot({ path: testInfo.outputPath(`text-${displayScale}-${zoom}.png`) });
        expect(identicalRows, `identical rows at display scale ${displayScale}, zoom ${zoom}`).toBe(true);
      }
    } finally {
      await context.close();
      await rm(profile, { recursive: true, force: true });
    }
  });
}

test("native zoom is isolated between window hosts and survives reload", async ({ baseURL }) => {
  const profile = await mkdtemp(join(tmpdir(), "browser-nvim-zoom-"));
  const extension = resolve("tests/e2e/fixtures/zoom-extension");
  const context = await chromium.launchPersistentContext(profile, {
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH === undefined ? {} : {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    }),
    headless: true,
    args: ["--no-sandbox", `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const first = await context.newPage();
    const second = await context.newPage();
    const legacy = await context.newPage();
    const legacySibling = await context.newPage();
    const addresses = [windowUrl(baseURL!), windowUrl(baseURL!), baseURL! + "/?zoom=legacy", baseURL! + "/?zoom=sibling"];
    const pages = [first, second, legacy, legacySibling];
    for (const [index, page] of pages.entries()) {
      await page.goto(addresses[index]!);
      await expect(page.locator("html")).toHaveAttribute("data-session-state", "ready");
    }
    expect(new URL(first.url()).hostname).not.toBe(new URL(second.url()).hostname);
    const baseline = await second.evaluate(() => devicePixelRatio);
    // Control: reproduce the original problem on two legacy 127.0.0.1 tabs.
    await nativeZoom(worker, legacy.url(), 1.5);
    await expect.poll(() => nativeZoom(worker, legacySibling.url())).toBeCloseTo(1.5);
    await expect.poll(() => nativeZoom(worker, first.url())).toBeCloseTo(1);
    await nativeZoom(worker, first.url(), 1.25);
    await expect.poll(() => first.evaluate(() => devicePixelRatio)).toBeCloseTo(baseline * 1.25);
    expect(await nativeZoom(worker, second.url())).toBeCloseTo(1);
    expect(await second.evaluate(() => devicePixelRatio)).toBeCloseTo(baseline);
    await nativeZoom(worker, second.url(), 0.8);
    expect(await nativeZoom(worker, first.url())).toBeCloseTo(1.25);
    await first.reload();
    await expect.poll(() => nativeZoom(worker, first.url())).toBeCloseTo(1.25);
    expect(await nativeZoom(worker, second.url())).toBeCloseTo(0.8);
    await nativeZoom(worker, first.url(), 1);
    expect(await nativeZoom(worker, second.url())).toBeCloseTo(0.8);
    expect(await nativeZoom(worker, legacy.url())).toBeCloseTo(1.5);
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});
