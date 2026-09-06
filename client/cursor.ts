import { PRIMARY_GRID_ID, type GridCursor } from "./grid";
import type { RendererMetrics } from "./renderer";

export interface CursorPoint {
  readonly column: number;
  readonly row: number;
}

/** Positions the cursor immediately; only viewport scrolling adds an offset. */
export class CanvasCursorPositioner {
  private hasCursor = false;

  public constructor(private readonly cursorCanvas: HTMLCanvasElement) {
    cursorCanvas.dataset.cursorMotionState = "idle";
    cursorCanvas.dataset.cursorAnimationCount = "0";
    cursorCanvas.dataset.cursorFrameCount = "0";
    cursorCanvas.dataset.lastCursorFrameCount = "0";
    this.clear();
  }

  public commit(
    metrics: RendererMetrics,
    cursor: GridCursor | null,
    viewportOffsetRows: number,
    screenPoint?: CursorPoint | null,
  ): void {
    const point = screenPoint === undefined
      ? cursor?.grid === PRIMARY_GRID_ID ? cursor : null
      : screenPoint;
    if (point === null || !Number.isFinite(viewportOffsetRows)) {
      this.clear();
      return;
    }
    this.hasCursor = true;
    this.shiftViewport(viewportOffsetRows, metrics);
  }

  /** Also apply synchronous scroll snaps before the next canvas paint. */
  public shiftViewport(viewportOffsetRows: number, metrics: RendererMetrics): void {
    if (!this.hasCursor || !Number.isFinite(viewportOffsetRows)) {
      return;
    }
    const y = Math.round(viewportOffsetRows * metrics.lineHeight * metrics.pixelRatio) / metrics.pixelRatio;
    this.cursorCanvas.dataset.cursorOffsetColumn = "0";
    this.cursorCanvas.dataset.cursorOffsetRow = viewportOffsetRows.toFixed(4);
    this.cursorCanvas.style.transform = y === 0 ? "" : `translate(0px, ${String(y)}px)`;
  }

  public destroy(): void {
    this.clear();
  }

  private clear(): void {
    this.hasCursor = false;
    this.cursorCanvas.style.transform = "";
    this.cursorCanvas.dataset.cursorOffsetColumn = "0";
    this.cursorCanvas.dataset.cursorOffsetRow = "0";
  }
}
