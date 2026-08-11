import { describe, expect, it } from "vitest";

import { CanvasCursorDecorationAnimator, primaryCursorRowMove } from "./decoration";
import type { RendererMetrics } from "./renderer";

const METRICS: RendererMetrics = {
  columns: 80,
  rows: 12,
  cellWidth: 8,
  lineHeight: 20,
  pixelRatio: 2,
  viewportWidth: 640,
  viewportHeight: 240,
};

interface DrawOperation {
  readonly source: FakeCanvas;
  readonly values: readonly number[];
}

class FakeContext {
  public readonly draws: DrawOperation[] = [];

  public save(): void {}
  public restore(): void {}
  public setTransform(): void {}
  public clearRect(): void {}
  public drawImage(source: FakeCanvas, ...values: number[]): void {
    this.draws.push({ source, values });
  }
}

class FakeCanvas {
  public width = 640;
  public height = 480;
  public hidden = false;
  public readonly dataset: Record<string, string> = {};
  public readonly style = { opacity: "" };
  public readonly context = new FakeContext();
  public readonly created: FakeCanvas[] = [];
  public readonly ownerDocument = {
    createElement: (name: string): FakeCanvas => {
      void name;
      const canvas = new FakeCanvas();
      this.created.push(canvas);
      return canvas;
    },
  };

  public getContext(kind: string): FakeContext {
    void kind;
    return this.context;
  }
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

  public get pendingFrames(): number {
    return this.callbacks.size;
  }
}

function animatorFixture(): {
  readonly animator: CanvasCursorDecorationAnimator;
  readonly base: FakeCanvas;
  readonly driver: FakeAnimationDriver;
  readonly overlay: FakeCanvas;
} {
  const base = new FakeCanvas();
  const overlay = new FakeCanvas();
  const driver = new FakeAnimationDriver();
  const animator = new CanvasCursorDecorationAnimator(
    base as unknown as HTMLCanvasElement,
    overlay as unknown as HTMLCanvasElement,
    driver,
  );
  animator.commit();
  return { animator, base, driver, overlay };
}

describe("cursor-decoration redraw detection", () => {
  it("returns only primary-grid row moves", () => {
    const previous = { grid: 1, row: 4, column: 8 };
    expect(primaryCursorRowMove([["grid_cursor_goto", [1, 5, 8]]], previous)).toEqual({
      fromRow: 4,
      toRow: 5,
    });
    expect(primaryCursorRowMove([["grid_cursor_goto", [1, 4, 9]]], previous)).toBeNull();
    expect(primaryCursorRowMove([["grid_cursor_goto", [2, 5, 8]]], previous)).toBeNull();
    expect(primaryCursorRowMove([["grid_cursor_goto", [1, -1, 8]]], previous)).toBeNull();
    expect(primaryCursorRowMove([["grid_line", [1, 5, 0, [["text"]]]]], previous)).toBeNull();
    expect(primaryCursorRowMove([["grid_cursor_goto", [1, 5, 8]]], null)).toBeNull();
  });
});

describe("canvas cursor-decoration animation", () => {
  it("moves a captured cursor row over the previous destination row", () => {
    const { animator, base, driver, overlay } = animatorFixture();

    expect(animator.prepare({ fromRow: 4, toRow: 5 }, METRICS)).toBe(true);
    expect(overlay.dataset.cursorDecorationState).toBe("pending");
    const composite = overlay.created[0];
    const source = overlay.created[1];
    const underlay = overlay.created[2];
    expect(composite?.context.draws[0]).toEqual({ source: base, values: [0, 0] });
    expect(source?.context.draws[0]?.values).toEqual([0, 160, 640, 40, 0, 0, 640, 40]);
    expect(underlay?.context.draws[0]?.values).toEqual([0, 200, 640, 40, 0, 0, 640, 40]);

    animator.commit();
    expect(overlay.hidden).toBe(false);
    expect(overlay.style.opacity).toBe("1");
    expect(overlay.dataset.cursorDecorationState).toBe("animating");
    expect(overlay.dataset.cursorDecorationAnimationCount).toBe("1");
    expect(overlay.context.draws.slice(-2).map((draw) => draw.values)).toEqual([
      [0, 200],
      [0, 160],
    ]);

    driver.runNext(75);
    const movingPosition = Number(overlay.dataset.cursorDecorationPositionRow);
    expect(movingPosition).toBeGreaterThan(4);
    expect(movingPosition).toBeLessThan(5);
    expect(overlay.dataset.cursorDecorationFrameCount).toBe("1");
    const movingRowTop = overlay.context.draws.at(-1)?.values[1] ?? 0;
    expect(movingRowTop).toBeGreaterThan(160);
    expect(movingRowTop).toBeLessThan(200);

    for (let timestamp = 91; timestamp <= 1_000; timestamp += 16) {
      driver.runNext(timestamp);
    }
    expect(overlay.hidden).toBe(true);
    expect(overlay.style.opacity).toBe("0");
    expect(overlay.dataset.cursorDecorationState).toBe("idle");
    expect(Number(overlay.dataset.lastCursorDecorationFrameCount)).toBeGreaterThan(2);
  });

  it("captures the current spatial composite and preserves velocity when rapidly retargeted", () => {
    const { animator, driver, overlay } = animatorFixture();
    animator.prepare({ fromRow: 4, toRow: 5 }, METRICS);
    animator.commit();
    driver.runNext(60);
    const interruptedPosition = Number(overlay.dataset.cursorDecorationPositionRow);
    const interruptedVelocity = Number(overlay.dataset.cursorDecorationVelocity);
    expect(interruptedPosition).toBeGreaterThan(4);
    expect(interruptedVelocity).toBeGreaterThan(0);

    driver.nowValue = 75;
    expect(animator.prepare({ fromRow: 5, toRow: 6 }, METRICS)).toBe(true);
    const rebasedComposite = overlay.created[3];
    expect(rebasedComposite?.context.draws).toHaveLength(2);
    expect(rebasedComposite?.context.draws[1]?.source).toBe(overlay);

    animator.commit();
    expect(Number(overlay.dataset.cursorDecorationPositionRow)).toBeGreaterThan(interruptedPosition);
    expect(Number(overlay.dataset.cursorDecorationPositionRow)).toBeLessThan(5);
    expect(Number(overlay.dataset.cursorDecorationVelocity)).toBeGreaterThan(0);
    expect(overlay.dataset.cursorDecorationAnimationCount).toBe("2");
    expect(driver.pendingFrames).toBe(1);
  });

  it("snaps and suppresses captures for invalid rows and motion policy changes", () => {
    const { animator, base, driver, overlay } = animatorFixture();
    expect(animator.prepare({ fromRow: -1, toRow: 2 }, METRICS)).toBe(false);
    animator.prepare({ fromRow: 4, toRow: 5 }, METRICS);
    animator.commit();
    driver.runNext(50);

    animator.cancel();
    expect(overlay.hidden).toBe(true);
    expect(driver.pendingFrames).toBe(0);

    animator.setReducedMotion(true);
    expect(animator.prepare({ fromRow: 4, toRow: 5 }, METRICS)).toBe(false);
    expect(overlay.dataset.cursorDecorationReducedMotion).toBe("true");

    animator.setReducedMotion(false);
    animator.prepare({ fromRow: 4, toRow: 5 }, METRICS);
    animator.commit();
    driver.runNext(40);
    animator.resize();
    expect(overlay.hidden).toBe(true);
    expect(driver.pendingFrames).toBe(0);

    base.width = 800;
    animator.resize();
    expect(overlay.width).toBe(800);
    expect(animator.prepare({ fromRow: 4, toRow: 5 }, METRICS)).toBe(false);
    animator.commit();
    expect(animator.prepare({ fromRow: 4, toRow: 5 }, METRICS)).toBe(true);
  });
});
