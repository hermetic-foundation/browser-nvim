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
