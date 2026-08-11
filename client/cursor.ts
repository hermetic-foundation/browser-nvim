import { PRIMARY_GRID_ID, type GridCursor } from "./grid";
import type { RendererMetrics } from "./renderer";
import { advanceCriticalSpring, type GridScrollRegion } from "./scroll";

export const DEFAULT_CURSOR_ANIMATION_DURATION_MS = 150;

const SETTLE_POSITION_EPSILON = 0.01;
const SETTLE_VELOCITY_EPSILON = 0.1;
const MAX_FRAME_DELTA_SECONDS = 0.1;

interface AnimationDriver {
  readonly now: () => number;
  readonly requestFrame: (callback: FrameRequestCallback) => number;
  readonly cancelFrame: (handle: number) => void;
}

export interface CursorPoint {
  readonly column: number;
  readonly row: number;
}

const DEFAULT_DRIVER: AnimationDriver = {
  now: () => performance.now(),
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
};

function primaryPoint(cursor: GridCursor | null): CursorPoint | null {
  return cursor?.grid === PRIMARY_GRID_ID ? { column: cursor.column, row: cursor.row } : null;
}

function samePoint(left: CursorPoint, right: CursorPoint): boolean {
  return left.column === right.column && left.row === right.row;
}

function pointInScrollRegion(point: CursorPoint, scroll: GridScrollRegion): boolean {
  const insideViewport =
    scroll.grid === PRIMARY_GRID_ID &&
    point.row >= scroll.top &&
    point.row < scroll.bottom &&
    point.column >= scroll.left &&
    point.column < scroll.right;
  return (
    insideViewport &&
    !(scroll.stationaryRegions ?? []).some(
      (region) =>
        point.row >= region.top &&
        point.row < region.bottom &&
        point.column >= region.left &&
        point.column < region.right,
    )
  );
}

/** Smooths the cursor independently while composing with the viewport's moving coordinate frame. */
export class CanvasCursorAnimator {
  private readonly driver: AnimationDriver;
  private base: CursorPoint | null = null;
  private target: CursorPoint | null = null;
  private positionColumn = 0;
  private positionRow = 0;
  private velocityColumn = 0;
  private velocityRow = 0;
  private viewportOffsetRows = 0;
  private frameHandle: number | null = null;
  private lastTimestamp = 0;
  private frameCount = 0;
  private reducedMotion = false;
  private metrics: RendererMetrics | null = null;

  public constructor(
    private readonly cursorCanvas: HTMLCanvasElement,
    driver: AnimationDriver = DEFAULT_DRIVER,
  ) {
    this.driver = driver;
    this.cursorCanvas.dataset.cursorMotionState = "idle";
    this.cursorCanvas.dataset.cursorOffsetColumn = "0";
    this.cursorCanvas.dataset.cursorOffsetRow = "0";
    this.cursorCanvas.dataset.cursorAnimationCount = "0";
    this.cursorCanvas.dataset.cursorFrameCount = "0";
    this.cursorCanvas.dataset.lastCursorFrameCount = "0";
    this.cursorCanvas.dataset.cursorReducedMotion = "false";
  }

  /** Retargets after the cursor bitmap has been painted at Neovim's authoritative cell. */
  public commit(
    metrics: RendererMetrics,
    cursor: GridCursor | null,
    viewportOffsetRows: number,
    screenPoint?: CursorPoint | null,
  ): void {
    const base = screenPoint === undefined ? primaryPoint(cursor) : screenPoint;
    this.metrics = metrics;
    if (base === null || !Number.isFinite(viewportOffsetRows)) {
      this.clear();
      return;
    }

    const target = { column: base.column, row: base.row + viewportOffsetRows };
    if (this.base === null || this.target === null || this.reducedMotion) {
      this.base = base;
      this.target = target;
      this.viewportOffsetRows = viewportOffsetRows;
      this.snapToTarget();
      return;
    }

    const timestamp = this.driver.now();
    if (this.frameHandle !== null) {
      this.advance(timestamp);
    }
    const targetChanged = !samePoint(this.target, target);
    this.base = base;
    this.target = target;
    this.viewportOffsetRows = viewportOffsetRows;
    this.lastTimestamp = timestamp;

    if (!targetChanged) {
      this.drawOffset();
      return;
    }

    const animationCount = Number(this.cursorCanvas.dataset.cursorAnimationCount ?? "0") + 1;
    this.frameCount = 0;
    this.cursorCanvas.dataset.cursorAnimationCount = String(animationCount);
    this.cursorCanvas.dataset.cursorFrameCount = "0";
    this.cursorCanvas.dataset.cursorMotionState = "animating";
    this.drawOffset();
    if (this.frameHandle === null) {
      this.frameHandle = this.driver.requestFrame((nextTimestamp) => this.step(nextTimestamp));
    }
  }

  /** Moves the cursor's coordinate frame with an in-flight viewport animation. */
  public shiftViewport(
    viewportOffsetRows: number,
    metrics: RendererMetrics,
    scroll?: GridScrollRegion | null,
  ): void {
    const appliedOffsetRows =
      scroll === undefined || (scroll !== null && this.base !== null && pointInScrollRegion(this.base, scroll))
        ? viewportOffsetRows
        : 0;
    if (
      this.base === null ||
      this.target === null ||
      !Number.isFinite(appliedOffsetRows) ||
      appliedOffsetRows === this.viewportOffsetRows
    ) {
      return;
    }
    const delta = appliedOffsetRows - this.viewportOffsetRows;
    this.metrics = metrics;
    this.viewportOffsetRows = appliedOffsetRows;
    this.positionRow += delta;
    this.target = { ...this.target, row: this.target.row + delta };
    this.drawOffset();
  }

  public resize(): void {
    this.snapToTarget();
  }

  public setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced;
    this.cursorCanvas.dataset.cursorReducedMotion = String(reduced);
    if (reduced) {
      this.snapToTarget();
    }
  }

  public cancel(): void {
    this.snapToTarget();
  }

  public destroy(): void {
    this.clear();
  }

  private step(timestamp: number): void {
    this.frameHandle = null;
    if (this.target === null) {
      return;
    }
    this.advance(timestamp);
    this.frameCount += 1;
    this.cursorCanvas.dataset.cursorFrameCount = String(this.frameCount);
    this.drawOffset();

    if (
      Math.abs(this.positionColumn - this.target.column) <= SETTLE_POSITION_EPSILON &&
      Math.abs(this.positionRow - this.target.row) <= SETTLE_POSITION_EPSILON &&
      Math.abs(this.velocityColumn) <= SETTLE_VELOCITY_EPSILON &&
      Math.abs(this.velocityRow) <= SETTLE_VELOCITY_EPSILON
    ) {
      this.snapToTarget();
      return;
    }
    this.frameHandle = this.driver.requestFrame((nextTimestamp) => this.step(nextTimestamp));
  }

  private advance(timestamp: number): void {
    const target = this.target;
    if (target === null) {
      return;
    }
    const deltaSeconds = Math.min(
      MAX_FRAME_DELTA_SECONDS,
      Math.max(0, (timestamp - this.lastTimestamp) / 1_000),
    );
    this.lastTimestamp = timestamp;
    const column = advanceCriticalSpring(
      { position: this.positionColumn, velocity: this.velocityColumn },
      target.column,
      deltaSeconds,
      DEFAULT_CURSOR_ANIMATION_DURATION_MS,
    );
    const row = advanceCriticalSpring(
      { position: this.positionRow, velocity: this.velocityRow },
      target.row,
      deltaSeconds,
      DEFAULT_CURSOR_ANIMATION_DURATION_MS,
    );
    this.positionColumn = column.position;
    this.velocityColumn = column.velocity;
    this.positionRow = row.position;
    this.velocityRow = row.velocity;
  }

  private drawOffset(): void {
    const base = this.base;
    const metrics = this.metrics;
    if (base === null || metrics === null) {
      this.clearTransform();
      return;
    }
    const offsetColumn = this.positionColumn - base.column;
    const offsetRow = this.positionRow - base.row;
    const x = Math.round(offsetColumn * metrics.cellWidth * metrics.pixelRatio) / metrics.pixelRatio;
    const y = Math.round(offsetRow * metrics.lineHeight * metrics.pixelRatio) / metrics.pixelRatio;
    this.cursorCanvas.dataset.cursorOffsetColumn = offsetColumn.toFixed(4);
    this.cursorCanvas.dataset.cursorOffsetRow = offsetRow.toFixed(4);
    this.cursorCanvas.style.transform = x === 0 && y === 0 ? "" : `translate(${String(x)}px, ${String(y)}px)`;
  }

  private snapToTarget(): void {
    if (this.frameHandle !== null) {
      this.driver.cancelFrame(this.frameHandle);
      this.frameHandle = null;
    }
    if (this.target !== null) {
      this.positionColumn = this.target.column;
      this.positionRow = this.target.row;
    }
    this.velocityColumn = 0;
    this.velocityRow = 0;
    if (this.frameCount > 0) {
      this.cursorCanvas.dataset.lastCursorFrameCount = String(this.frameCount);
    }
    this.frameCount = 0;
    this.cursorCanvas.dataset.cursorFrameCount = "0";
    this.cursorCanvas.dataset.cursorMotionState = "idle";
    this.drawOffset();
  }

  private clear(): void {
    if (this.frameHandle !== null) {
      this.driver.cancelFrame(this.frameHandle);
      this.frameHandle = null;
    }
    this.base = null;
    this.target = null;
    this.positionColumn = 0;
    this.positionRow = 0;
    this.velocityColumn = 0;
    this.velocityRow = 0;
    this.viewportOffsetRows = 0;
    this.frameCount = 0;
    this.cursorCanvas.dataset.cursorFrameCount = "0";
    this.cursorCanvas.dataset.cursorMotionState = "idle";
    this.clearTransform();
  }

  private clearTransform(): void {
    this.cursorCanvas.style.transform = "";
    this.cursorCanvas.dataset.cursorOffsetColumn = "0";
    this.cursorCanvas.dataset.cursorOffsetRow = "0";
  }
}
