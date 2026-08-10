import { describe, expect, it } from "vitest";

import { CanvasCursorAnimator } from "./cursor";
import type { RendererMetrics } from "./renderer";

const METRICS: RendererMetrics = {
  columns: 80,
  rows: 24,
  cellWidth: 8,
  lineHeight: 20,
  pixelRatio: 2,
  viewportWidth: 640,
  viewportHeight: 480,
};

class FakeCanvas {
  public readonly dataset: Record<string, string> = {};
  public readonly style = { transform: "" };
}

class FakeAnimationDriver {
  public nowValue = 0;
  private nextHandle = 1;
  private readonly callbacks = new Map<number, FrameRequestCallback>();

  public readonly now = (): number => this.nowValue;

  public readonly requestFrame = (callback: FrameRequestCallback): number => {
    const handle = this.nextHandle;
    this.nextHandle += 1;
    this.callbacks.set(handle, callback);
    return handle;
  };

  public readonly cancelFrame = (handle: number): void => {
    this.callbacks.delete(handle);
  };

  public runNext(timestamp: number): void {
    this.nowValue = timestamp;
    const entry = this.callbacks.entries().next().value as [number, FrameRequestCallback] | undefined;
    if (entry === undefined) {
      return;
    }
    this.callbacks.delete(entry[0]);
    entry[1](timestamp);
  }
}

function primaryCursor(row: number, column = 4): { readonly grid: 1; readonly row: number; readonly column: number } {
  return { grid: 1, row, column };
}

describe("canvas cursor animation", () => {
  it("springs between ordinary cursor cells and preserves visual continuity when reversing", () => {
    const canvas = new FakeCanvas();
    const driver = new FakeAnimationDriver();
    const animator = new CanvasCursorAnimator(canvas as unknown as HTMLCanvasElement, driver);

    animator.commit(METRICS, primaryCursor(10), 0);
    expect(canvas.dataset.cursorMotionState).toBe("idle");
    expect(canvas.style.transform).toBe("");

    animator.commit(METRICS, primaryCursor(11), 0);
    expect(canvas.dataset.cursorMotionState).toBe("animating");
    expect(canvas.dataset.cursorAnimationCount).toBe("1");
    expect(canvas.dataset.cursorOffsetRow).toBe("-1.0000");
    expect(canvas.style.transform).toBe("translate(0px, -20px)");

    driver.runNext(75);
    const downwardOffset = Number(canvas.dataset.cursorOffsetRow);
    expect(downwardOffset).toBeGreaterThan(-1);
    expect(downwardOffset).toBeLessThan(0);
    const visualRowBeforeReverse = 11 + downwardOffset;

    animator.commit(METRICS, primaryCursor(10), 0);
    expect(canvas.dataset.cursorAnimationCount).toBe("2");
    const upwardOffset = Number(canvas.dataset.cursorOffsetRow);
    expect(10 + upwardOffset).toBeCloseTo(visualRowBeforeReverse, 3);
    expect(upwardOffset).toBeGreaterThan(0);

    for (let timestamp = 91; timestamp <= 1_200; timestamp += 16) {
      driver.runNext(timestamp);
    }
    expect(canvas.dataset.cursorMotionState).toBe("idle");
    expect(canvas.style.transform).toBe("");
    expect(Number(canvas.dataset.lastCursorFrameCount)).toBeGreaterThan(1);
  });

  it("composes logical cursor movement with the viewport coordinate frame", () => {
    const canvas = new FakeCanvas();
    const driver = new FakeAnimationDriver();
    const animator = new CanvasCursorAnimator(canvas as unknown as HTMLCanvasElement, driver);

    animator.commit(METRICS, primaryCursor(11), 0);
    animator.commit(METRICS, primaryCursor(9), 3);
    expect(canvas.dataset.cursorOffsetRow).toBe("2.0000");
    expect(canvas.style.transform).toBe("translate(0px, 40px)");
    expect(canvas.dataset.cursorMotionState).toBe("animating");

    animator.shiftViewport(2, METRICS);
    expect(canvas.dataset.cursorOffsetRow).toBe("1.0000");
    expect(canvas.style.transform).toBe("translate(0px, 20px)");
    driver.runNext(50);
    expect(Number(canvas.dataset.cursorOffsetRow)).toBeGreaterThan(1);
  });

  it("follows a pure viewport scroll without starting a redundant cursor spring", () => {
    const canvas = new FakeCanvas();
    const animator = new CanvasCursorAnimator(canvas as unknown as HTMLCanvasElement, new FakeAnimationDriver());

    animator.commit(METRICS, primaryCursor(11), 0);
    animator.commit(METRICS, primaryCursor(10), 1);
    expect(canvas.dataset.cursorMotionState).toBe("idle");
    expect(canvas.dataset.cursorAnimationCount).toBe("0");
    expect(canvas.dataset.cursorOffsetRow).toBe("1.0000");

    animator.shiftViewport(0, METRICS);
    expect(canvas.dataset.cursorOffsetRow).toBe("0.0000");
    expect(canvas.style.transform).toBe("");
  });

  it("applies viewport motion only when the cursor belongs to the scrolling region", () => {
    const canvas = new FakeCanvas();
    const animator = new CanvasCursorAnimator(canvas as unknown as HTMLCanvasElement, new FakeAnimationDriver());
    animator.commit(METRICS, primaryCursor(10, 4), 0);

    animator.shiftViewport(2, METRICS, { grid: 1, top: 0, bottom: 24, left: 40, right: 80, rowDelta: 2 });
    expect(canvas.dataset.cursorOffsetRow).toBe("0.0000");
    expect(canvas.style.transform).toBe("");

    animator.shiftViewport(2, METRICS, { grid: 1, top: 0, bottom: 24, left: 0, right: 40, rowDelta: 2 });
    expect(canvas.dataset.cursorOffsetRow).toBe("2.0000");
    expect(canvas.style.transform).toBe("translate(0px, 40px)");

    animator.shiftViewport(2, METRICS, {
      grid: 1,
      top: 0,
      bottom: 24,
      left: 0,
      right: 40,
      rowDelta: 2,
      stationaryRegions: [{ grid: 1, top: 8, bottom: 12, left: 0, right: 20 }],
    });
    expect(canvas.dataset.cursorOffsetRow).toBe("0.0000");
    expect(canvas.style.transform).toBe("");

    animator.shiftViewport(1, METRICS, { grid: 1, top: 0, bottom: 24, left: 40, right: 80, rowDelta: 1 });
    expect(canvas.dataset.cursorOffsetRow).toBe("0.0000");
    expect(canvas.style.transform).toBe("");
  });

  it("snaps for reduced motion, resize, and non-primary cursors", () => {
    const canvas = new FakeCanvas();
    const animator = new CanvasCursorAnimator(canvas as unknown as HTMLCanvasElement, new FakeAnimationDriver());

    animator.commit(METRICS, primaryCursor(4), 0);
    animator.commit(METRICS, primaryCursor(5), 0);
    animator.setReducedMotion(true);
    expect(canvas.dataset.cursorReducedMotion).toBe("true");
    expect(canvas.dataset.cursorMotionState).toBe("idle");
    expect(canvas.style.transform).toBe("");

    animator.setReducedMotion(false);
    animator.commit(METRICS, primaryCursor(6), 0);
    animator.resize();
    expect(canvas.style.transform).toBe("");

    animator.commit(METRICS, { grid: 2, row: 1, column: 1 }, 0);
    expect(canvas.dataset.cursorMotionState).toBe("idle");
    expect(canvas.style.transform).toBe("");
  });
});
