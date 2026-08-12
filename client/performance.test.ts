import { describe, expect, it } from "vitest";

import { FramePerformanceMonitor } from "./performance";
import type { RendererFrameStats } from "./renderer";

const render: RendererFrameStats = {
  animatedBackgroundCells: 80,
  animatedCacheBuilds: 1,
  animatedCacheHits: 0,
  animatedContentCells: 80,
  animatedGrids: 1,
  authoritativeBackgroundCells: 100,
  authoritativeContentCells: 100,
  backgroundFills: 12,
  decorations: 2,
  fullRender: true,
  glyphs: 90,
  grids: 2,
  highlightLookups: 362,
};

describe("frame performance monitor", () => {
  it("correlates accumulated redraw work with bounded animation render samples", () => {
    let now = 10;
    const monitor = new FramePerformanceMonitor(true, () => now);
    monitor.recordAnimationFrame(100);
    monitor.recordRedraw(2, 0.75, 15);
    monitor.recordRedraw(3, 1.25, 20);
    monitor.recordAnimationFrame(116.5);
    now = 20;
    monitor.recordRender(4, render);

    expect(monitor.snapshot()).toMatchObject({
      samples: [
        {
          animationFrameIntervalMs: 16.5,
          eventCount: 35,
          historySyncMs: 2,
          redrawMs: 5,
          render,
          renderMs: 4,
          timestamp: 20,
        },
      ],
      summary: {
        animationFrameIntervalMs: { maximum: 16.5, median: 16.5, p95: 16.5 },
        renderMs: { maximum: 4, median: 4, p95: 4 },
      },
    });
  });

  it("does not read clocks or retain samples when disabled", () => {
    let clockReads = 0;
    const monitor = new FramePerformanceMonitor(false, () => {
      clockReads += 1;
      return 10;
    });

    expect(monitor.start()).toBe(0);
    expect(monitor.elapsed(0)).toBe(0);
    monitor.recordAnimationFrame(16);
    monitor.recordRedraw(2, 1, 10);
    monitor.recordRender(3, render);

    expect(clockReads).toBe(0);
    expect(monitor.snapshot().samples).toEqual([]);
  });
});
