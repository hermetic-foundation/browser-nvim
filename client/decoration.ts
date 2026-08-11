import { PRIMARY_GRID_ID, type GridCursor } from "./grid";

export const DEFAULT_CURSOR_DECORATION_DURATION_MS = 150;

const MAX_FRAME_DELTA_MS = 100;

interface AnimationDriver {
  readonly now: () => number;
  readonly requestFrame: (callback: FrameRequestCallback) => number;
  readonly cancelFrame: (handle: number) => void;
}

const DEFAULT_DRIVER: AnimationDriver = {
  now: () => performance.now(),
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
};

function easeOutCubic(progress: number): number {
  return 1 - (1 - progress) ** 3;
}

function primaryCursorTarget(events: readonly unknown[]): GridCursor | null {
  let target: GridCursor | null = null;
  for (const rawEvent of events) {
    if (!Array.isArray(rawEvent) || rawEvent[0] !== "grid_cursor_goto") {
      continue;
    }
    for (let index = 1; index < rawEvent.length; index += 1) {
      const parameters = rawEvent[index];
      if (
        !Array.isArray(parameters) ||
        parameters[0] !== PRIMARY_GRID_ID ||
        typeof parameters[1] !== "number" ||
        !Number.isInteger(parameters[1]) ||
        parameters[1] < 0 ||
        typeof parameters[2] !== "number" ||
        !Number.isInteger(parameters[2]) ||
        parameters[2] < 0
      ) {
        continue;
      }
      target = { grid: PRIMARY_GRID_ID, row: parameters[1], column: parameters[2] };
    }
  }
  return target;
}

/** Detects a row transition whose decoration changes can be blended independently of the cursor. */
export function hasPrimaryCursorRowMove(events: readonly unknown[], previous: GridCursor | null): boolean {
  const target = primaryCursorTarget(events);
  return previous?.grid === PRIMARY_GRID_ID && target !== null && target.row !== previous.row;
}

/**
 * Cross-fades the previously rendered grid while the independent cursor layer
 * springs to its new row. This keeps CursorLine and relative-number redraws
 * from visually snapping ahead of the cursor.
 */
export class CanvasCursorDecorationAnimator {
  private readonly context: CanvasRenderingContext2D;
  private readonly driver: AnimationDriver;
  private pending: HTMLCanvasElement | null = null;
  private frameHandle: number | null = null;
  private hasRenderedFrame = false;
  private active = false;
  private opacity = 0;
  private elapsedMs = 0;
  private lastTimestamp = 0;
  private frameCount = 0;
  private reducedMotion = false;

  public constructor(
    private readonly baseCanvas: HTMLCanvasElement,
    private readonly overlayCanvas: HTMLCanvasElement,
    driver: AnimationDriver = DEFAULT_DRIVER,
  ) {
    const context = overlayCanvas.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D cursor-decoration rendering is unavailable");
    }
    this.context = context;
    this.driver = driver;
    this.overlayCanvas.hidden = true;
    this.overlayCanvas.style.opacity = "0";
    this.overlayCanvas.dataset.cursorDecorationState = "idle";
    this.overlayCanvas.dataset.cursorDecorationOpacity = "0";
    this.overlayCanvas.dataset.cursorDecorationAnimationCount = "0";
    this.overlayCanvas.dataset.cursorDecorationFrameCount = "0";
    this.overlayCanvas.dataset.lastCursorDecorationFrameCount = "0";
    this.overlayCanvas.dataset.cursorDecorationReducedMotion = "false";
  }

  /** Captures the exact currently displayed grid, including an interrupted fade. */
  public prepare(): boolean {
    if (
      this.reducedMotion ||
      !this.hasRenderedFrame ||
      this.baseCanvas.width !== this.overlayCanvas.width ||
      this.baseCanvas.height !== this.overlayCanvas.height
    ) {
      this.cancel();
      return false;
    }

    if (this.active) {
      this.advance(this.driver.now());
      this.drawOpacity();
    }
    const source = this.overlayCanvas.ownerDocument.createElement("canvas");
    source.width = this.baseCanvas.width;
    source.height = this.baseCanvas.height;
    const context = source.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D cursor-decoration capture is unavailable");
    }
    context.drawImage(this.baseCanvas, 0, 0);
    if (this.active && this.opacity > 0) {
      context.save();
      context.globalAlpha = this.opacity;
      context.drawImage(this.overlayCanvas, 0, 0);
      context.restore();
    }

    this.stopActive();
    this.pending = source;
    this.overlayCanvas.dataset.cursorDecorationState = "pending";
    return true;
  }

  /** Starts the fade after the authoritative destination grid has been rendered. */
  public commit(): void {
    const pending = this.pending;
    this.pending = null;
    this.hasRenderedFrame = true;
    if (pending === null) {
      return;
    }
    if (
      this.reducedMotion ||
      pending.width !== this.baseCanvas.width ||
      pending.height !== this.baseCanvas.height ||
      this.overlayCanvas.width !== this.baseCanvas.width ||
      this.overlayCanvas.height !== this.baseCanvas.height
    ) {
      this.stopActive();
      return;
    }

    this.context.save();
    this.context.setTransform(1, 0, 0, 1, 0, 0);
    this.context.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
    this.context.globalAlpha = 1;
    this.context.drawImage(pending, 0, 0);
    this.context.restore();

    this.active = true;
    this.opacity = 1;
    this.elapsedMs = 0;
    this.lastTimestamp = this.driver.now();
    this.frameCount = 0;
    this.overlayCanvas.hidden = false;
    this.overlayCanvas.dataset.cursorDecorationState = "animating";
    this.overlayCanvas.dataset.cursorDecorationAnimationCount = String(
      Number(this.overlayCanvas.dataset.cursorDecorationAnimationCount ?? "0") + 1,
    );
    this.overlayCanvas.dataset.cursorDecorationFrameCount = "0";
    this.drawOpacity();
    this.frameHandle = this.driver.requestFrame((timestamp) => this.step(timestamp));
  }

  public resize(): void {
    const changed =
      this.overlayCanvas.width !== this.baseCanvas.width ||
      this.overlayCanvas.height !== this.baseCanvas.height;
    this.cancel();
    if (changed) {
      this.overlayCanvas.width = this.baseCanvas.width;
      this.overlayCanvas.height = this.baseCanvas.height;
      this.hasRenderedFrame = false;
    }
  }

  public setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced;
    this.overlayCanvas.dataset.cursorDecorationReducedMotion = String(reduced);
    if (reduced) {
      this.cancel();
    }
  }

  public cancel(): void {
    this.pending = null;
    this.stopActive();
  }

  public destroy(): void {
    this.cancel();
  }

  private step(timestamp: number): void {
    this.frameHandle = null;
    if (!this.active) {
      return;
    }
    this.advance(timestamp);
    this.frameCount += 1;
    this.overlayCanvas.dataset.cursorDecorationFrameCount = String(this.frameCount);
    this.drawOpacity();
    if (this.opacity <= 0) {
      this.stopActive();
      return;
    }
    this.frameHandle = this.driver.requestFrame((nextTimestamp) => this.step(nextTimestamp));
  }

  private advance(timestamp: number): void {
    const delta = Math.min(MAX_FRAME_DELTA_MS, Math.max(0, timestamp - this.lastTimestamp));
    this.lastTimestamp = timestamp;
    this.elapsedMs += delta;
    const progress = Math.min(1, this.elapsedMs / DEFAULT_CURSOR_DECORATION_DURATION_MS);
    this.opacity = 1 - easeOutCubic(progress);
  }

  private drawOpacity(): void {
    const opacity = Math.max(0, Math.min(1, this.opacity));
    this.overlayCanvas.style.opacity = opacity.toFixed(4);
    this.overlayCanvas.dataset.cursorDecorationOpacity = opacity.toFixed(4);
  }

  private stopActive(): void {
    if (this.frameHandle !== null) {
      this.driver.cancelFrame(this.frameHandle);
      this.frameHandle = null;
    }
    if (this.frameCount > 0) {
      this.overlayCanvas.dataset.lastCursorDecorationFrameCount = String(this.frameCount);
    }
    this.active = false;
    this.opacity = 0;
    this.elapsedMs = 0;
    this.frameCount = 0;
    this.overlayCanvas.hidden = true;
    this.overlayCanvas.style.opacity = "0";
    this.overlayCanvas.dataset.cursorDecorationState = "idle";
    this.overlayCanvas.dataset.cursorDecorationOpacity = "0";
    this.overlayCanvas.dataset.cursorDecorationFrameCount = "0";
  }
}
