import { describe, expect, it } from "vitest";

import { CanvasCursorDecorationAnimator, hasPrimaryCursorRowMove } from "./decoration";

interface DrawOperation {
  readonly alpha: number;
  readonly source: FakeCanvas;
}

class FakeContext {
  public globalAlpha = 1;
  public readonly draws: DrawOperation[] = [];

  public save(): void {}
  public restore(): void {
    this.globalAlpha = 1;
  }
  public setTransform(): void {}
  public clearRect(): void {}
  public drawImage(source: FakeCanvas): void {
    this.draws.push({ alpha: this.globalAlpha, source });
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
  it("recognizes only primary-grid row moves", () => {
    const previous = { grid: 1, row: 4, column: 8 };
    expect(hasPrimaryCursorRowMove([["grid_cursor_goto", [1, 5, 8]]], previous)).toBe(true);
    expect(hasPrimaryCursorRowMove([["grid_cursor_goto", [1, 4, 9]]], previous)).toBe(false);
    expect(hasPrimaryCursorRowMove([["grid_cursor_goto", [2, 5, 8]]], previous)).toBe(false);
    expect(hasPrimaryCursorRowMove([["grid_cursor_goto", [1, -1, 8]]], previous)).toBe(false);
    expect(hasPrimaryCursorRowMove([["grid_line", [1, 5, 0, [["text"]]]]], previous)).toBe(false);
    expect(hasPrimaryCursorRowMove([["grid_cursor_goto", [1, 5, 8]]], null)).toBe(false);
  });
});

describe("canvas cursor-decoration animation", () => {
  it("fades a captured source over the newly rendered grid", () => {
    const { animator, base, driver, overlay } = animatorFixture();

    expect(animator.prepare()).toBe(true);
    expect(overlay.dataset.cursorDecorationState).toBe("pending");
    expect(overlay.created[0]?.context.draws[0]?.source).toBe(base);

    animator.commit();
    expect(overlay.hidden).toBe(false);
    expect(overlay.style.opacity).toBe("1.0000");
    expect(overlay.dataset.cursorDecorationState).toBe("animating");
    expect(overlay.dataset.cursorDecorationAnimationCount).toBe("1");

    driver.runNext(75);
    expect(Number(overlay.style.opacity)).toBeGreaterThan(0);
    expect(Number(overlay.style.opacity)).toBeLessThan(1);
    expect(overlay.dataset.cursorDecorationFrameCount).toBe("1");

    driver.runNext(150);
    expect(overlay.hidden).toBe(true);
    expect(overlay.style.opacity).toBe("0");
    expect(overlay.dataset.cursorDecorationState).toBe("idle");
    expect(overlay.dataset.lastCursorDecorationFrameCount).toBe("2");
  });

  it("captures the current composite when rapidly retargeted", () => {
    const { animator, base, driver, overlay } = animatorFixture();
    animator.prepare();
    animator.commit();
    driver.runNext(60);
    const interruptedOpacity = Number(overlay.style.opacity);

    driver.nowValue = 75;
    expect(animator.prepare()).toBe(true);
    const composite = overlay.created[1];
    expect(composite?.context.draws).toHaveLength(2);
    expect(composite?.context.draws[0]?.source).toBe(base);
    expect(composite?.context.draws[0]?.alpha).toBe(1);
    expect(composite?.context.draws[1]?.source).toBe(overlay);
    expect(composite?.context.draws[1]?.alpha).toBeLessThan(interruptedOpacity);
    expect(composite?.context.draws[1]?.alpha).toBeGreaterThan(0);

    animator.commit();
    expect(overlay.style.opacity).toBe("1.0000");
    expect(overlay.dataset.cursorDecorationAnimationCount).toBe("2");
    expect(driver.pendingFrames).toBe(1);
  });

  it("snaps and suppresses captures for scrolling policy changes", () => {
    const { animator, base, driver, overlay } = animatorFixture();
    animator.prepare();
    animator.commit();
    driver.runNext(50);

    animator.cancel();
    expect(overlay.hidden).toBe(true);
    expect(driver.pendingFrames).toBe(0);

    animator.setReducedMotion(true);
    expect(animator.prepare()).toBe(false);
    expect(overlay.dataset.cursorDecorationReducedMotion).toBe("true");
    expect(overlay.created).toHaveLength(1);

    animator.setReducedMotion(false);
    animator.prepare();
    animator.commit();
    driver.runNext(40);
    animator.resize();
    expect(overlay.hidden).toBe(true);
    expect(driver.pendingFrames).toBe(0);

    base.width = 800;
    animator.resize();
    expect(overlay.width).toBe(800);
    expect(animator.prepare()).toBe(false);
    animator.commit();
    expect(animator.prepare()).toBe(true);
  });
});
