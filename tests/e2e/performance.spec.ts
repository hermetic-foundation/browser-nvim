import { expect, test, type Page } from "@playwright/test";

import type { FramePerformanceSnapshot } from "../../client/performance";

type ProfilingWindow = Window & {
  __browserNvimPerformance?: {
    readonly reset: () => void;
    readonly snapshot: () => FramePerformanceSnapshot;
  };
};

async function performanceApi(page: Page, action: "reset" | "snapshot"): Promise<FramePerformanceSnapshot | null> {
  return page.evaluate((requestedAction) => {
    const api = (window as ProfilingWindow).__browserNvimPerformance;
    if (api === undefined) {
      throw new Error("Browser Neovim performance profiling is unavailable");
    }
    if (requestedAction === "reset") {
      api.reset();
      return null;
    }
    return api.snapshot();
  }, action);
}

test("profiles animation cadence and canvas work", async ({ page }, testInfo) => {
  await page.goto("/?profile");
  await expect(page.locator("html")).toHaveAttribute("data-session-state", "ready");
  await page.keyboard.press(":");
  await page.keyboard.insertText(
    `enew! | call setline(1, map(range(1, 300), 'printf("profile line %03d", v:val)'))`,
  );
  await page.keyboard.press("Enter");
  await page.keyboard.type("150Gzz");

  const canvas = page.getByTestId("nvim-grid");
  await expect(canvas).toHaveAttribute("data-scroll-state", "idle", { timeout: 3_000 });
  await performanceApi(page, "reset");
  const animationCount = Number((await canvas.getAttribute("data-scroll-animation-count")) ?? "0");
  await page.keyboard.type("10");
  await page.keyboard.press("Control+e");
  await expect
    .poll(async () => Number((await canvas.getAttribute("data-scroll-animation-count")) ?? "0"))
    .toBeGreaterThan(animationCount);
  await expect(canvas).toHaveAttribute("data-scroll-state", "idle", { timeout: 3_000 });

  const snapshot = await performanceApi(page, "snapshot");
  expect(snapshot).not.toBeNull();
  const samples = snapshot?.samples ?? [];
  const animated = samples.filter((sample) => sample.render.animatedGrids > 0);
  expect(samples.length).toBeGreaterThanOrEqual(3);
  expect(animated.length).toBeGreaterThanOrEqual(3);
  expect(animated.some((sample) => sample.render.animatedBackgroundCells > 0)).toBe(true);
  expect(animated.some((sample) => sample.render.animatedCacheBuilds > 0)).toBe(true);
  expect(animated.some((sample) => sample.render.animatedCacheHits > 0)).toBe(true);
  expect(animated.some((sample) => sample.render.drawStyleCacheHits > 0)).toBe(true);
  // Once the palette is prepared, cell count must not multiply highlight work.
  expect(animated.every((sample) => sample.render.highlightLookups < 32)).toBe(true);
  expect(
    animated.filter((sample) => sample.render.animatedCacheBuilds > 0).every((sample) => {
      const paintedCells =
        sample.render.authoritativeBackgroundCells + sample.render.animatedBackgroundCells;
      return sample.render.backgroundFills * 10 < paintedCells;
    }),
  ).toBe(true);
  expect(
    Math.max(...animated.map((sample) => sample.render.authoritativeBackgroundCells)),
  ).toBeLessThanOrEqual(
    Math.max(...animated.map((sample) => sample.render.animatedBackgroundCells)) * 1.2,
  );
  expect(snapshot?.summary.animationFrameIntervalMs.median ?? 0).toBeGreaterThan(0);
  expect(snapshot?.summary.animationFrameLatencyMs.median ?? Number.POSITIVE_INFINITY).toBeLessThan(
    12,
  );
  expect(snapshot?.summary.renderMs.maximum ?? 0).toBeLessThan(1_000);
  const cacheHitFrames = animated.filter(
    (sample) => sample.render.animatedCacheHits > 0 && sample.eventCount === 0,
  );
  expect(cacheHitFrames.length).toBeGreaterThanOrEqual(2);
  expect(cacheHitFrames.every((sample) => sample.render.animatedGrids > 0)).toBe(true);

  await testInfo.attach("frame-performance.json", {
    body: JSON.stringify(snapshot, null, 2),
    contentType: "application/json",
  });
  if (process.env.BROWSER_NVIM_E2E_PROFILE_REPORT === "1") {
    console.log(`BROWSER_NVIM_PERFORMANCE ${JSON.stringify(snapshot)}`);
  }
});
