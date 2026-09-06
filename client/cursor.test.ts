import { describe, expect, it } from "vitest";

import { CanvasCursorPositioner } from "./cursor";
import type { RendererMetrics } from "./renderer";

const METRICS: RendererMetrics = {
  columns: 80, rows: 24, cellWidth: 8, lineHeight: 20, pixelRatio: 2,
  viewportWidth: 640, viewportHeight: 480,
};

describe("immediate cursor positioning", () => {
  it("never offsets cursor movement but follows the scrolling text exactly", () => {
    const canvas = { dataset: {} as Record<string, string>, style: { transform: "" } };
    const positioner = new CanvasCursorPositioner(canvas as unknown as HTMLCanvasElement);
    const movements = [[10, 4, 0], [11, 5, 0], [9, 20, 2.5], [9, 21, 1.25], [8, 2, 0]] as const;
    for (const [row, column, scroll] of movements) {
      positioner.commit(METRICS, { grid: 1, row, column }, scroll);
      expect(Number(canvas.dataset.cursorOffsetColumn)).toBe(0);
      expect(Number(canvas.dataset.cursorOffsetRow)).toBe(scroll);
      expect(canvas.style.transform).toBe(scroll === 0 ? "" : `translate(0px, ${String(scroll * 20)}px)`);
      expect(canvas.dataset.cursorAnimationCount).toBe("0");
    }
    positioner.commit(METRICS, null, 3);
    expect(canvas.style.transform).toBe("");
  });

  it("supports resolved split positions and clears invalid offsets", () => {
    const canvas = { dataset: {} as Record<string, string>, style: { transform: "" } };
    const positioner = new CanvasCursorPositioner(canvas as unknown as HTMLCanvasElement);
    positioner.commit(METRICS, { grid: 2, row: 1, column: 2 }, 0.333, { row: 10, column: 20 });
    expect(canvas.style.transform).toBe("translate(0px, 6.5px)");
    positioner.shiftViewport(0, METRICS);
    expect(canvas.style.transform).toBe("");
    positioner.commit(METRICS, { grid: 2, row: 1, column: 2 }, NaN, { row: 10, column: 20 });
    expect(canvas.style.transform).toBe("");
    positioner.destroy();
    expect(canvas.style.transform).toBe("");
  });
});
