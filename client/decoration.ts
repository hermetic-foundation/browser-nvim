import { PRIMARY_GRID_ID, type GridCursor } from "./grid";
import type { RendererMetrics } from "./renderer";
import { advanceCriticalSpring } from "./scroll";

export const DEFAULT_CURSOR_DECORATION_DURATION_MS = 150;

const SETTLE_POSITION_EPSILON = 0.01;
const SETTLE_VELOCITY_EPSILON = 0.1;
const MAX_FRAME_DELTA_SECONDS = 0.1;

interface AnimationDriver {
  readonly now: () => number;
  readonly requestFrame: (callback: FrameRequestCallback) => number;
  readonly cancelFrame: (handle: number) => void;
}

export interface CursorRowMove {
  readonly fromRow: number;
  readonly toRow: number;
}

interface PendingDecoration {
  readonly source: HTMLCanvasElement;
  readonly underlay: HTMLCanvasElement;
  readonly targetRow: number;
  readonly metrics: RendererMetrics;
  readonly startPosition: number;
  readonly velocity: number;
}

interface ActiveDecoration extends PendingDecoration {
  position: number;
  velocity: number;
  lastTimestamp: number;
  frameCount: number;
}

const DEFAULT_DRIVER: AnimationDriver = {
  now: () => performance.now(),
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
};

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

/** Returns a primary-grid cursor row transition whose decorations can move with the cursor spring. */
export function primaryCursorRowMove(
  events: readonly unknown[],
  previous: GridCursor | null,
): CursorRowMove | null {
  const target = primaryCursorTarget(events);
  return previous?.grid === PRIMARY_GRID_ID && target !== null && target.row !== previous.row
    ? { fromRow: previous.row, toRow: target.row }
    : null;
}

/** Moves the previously rendered cursor row over an authoritative, undecorated destination row. */
export class CanvasCursorDecorationAnimator {
  private readonly context: CanvasRenderingContext2D;
  private readonly driver: AnimationDriver;
  private pending: PendingDecoration | null = null;
  private active: ActiveDecoration | null = null;
  private frameHandle: number | null = null;
  private hasRenderedFrame = false;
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
    this.overlayCanvas.dataset.cursorDecorationPositionRow = "0";
    this.overlayCanvas.dataset.cursorDecorationVelocity = "0";
    this.overlayCanvas.dataset.cursorDecorationAnimationCount = "0";
    this.overlayCanvas.dataset.cursorDecorationFrameCount = "0";
    this.overlayCanvas.dataset.lastCursorDecorationFrameCount = "0";
    this.overlayCanvas.dataset.cursorDecorationReducedMotion = "false";
  }

  /** Captures the displayed cursor row and the destination row before Neovim mutates the base grid. */
  public prepare(move: CursorRowMove, metrics: RendererMetrics): boolean {
    if (
      this.reducedMotion ||
      !this.hasRenderedFrame ||
      this.baseCanvas.width !== this.overlayCanvas.width ||
      this.baseCanvas.height !== this.overlayCanvas.height ||
      !this.validRow(move.fromRow, metrics) ||
      !this.validRow(move.toRow, metrics)
    ) {
      this.cancel();
      return false;
    }

    const timestamp = this.driver.now();
    const active = this.active;
    let startPosition = move.fromRow;
    let velocity = 0;
    if (active !== null && active.targetRow === move.fromRow) {
      this.advance(timestamp);
      this.drawActive();
      startPosition = active.position;
      velocity = active.velocity;
    }

    const composite = this.captureComposite();
    const source = this.captureRow(composite, startPosition, metrics);
    const underlay = this.captureRow(composite, move.toRow, metrics);
    this.stopActive();
    this.pending = {
      source,
      underlay,
      targetRow: move.toRow,
      metrics,
      startPosition,
      velocity,
    };
    this.overlayCanvas.dataset.cursorDecorationState = "pending";
    return true;
  }

  /** Starts the spatial row transition after the authoritative destination grid has rendered. */
  public commit(): void {
    const pending = this.pending;
    this.pending = null;
    this.hasRenderedFrame = true;
    if (pending === null) {
      return;
    }
    if (
      this.reducedMotion ||
      pending.source.width !== this.baseCanvas.width ||
      pending.underlay.width !== this.baseCanvas.width ||
      this.overlayCanvas.width !== this.baseCanvas.width ||
      this.overlayCanvas.height !== this.baseCanvas.height
    ) {
      this.stopActive();
      return;
    }

    this.active = {
      ...pending,
      position: pending.startPosition,
      velocity: pending.velocity,
      lastTimestamp: this.driver.now(),
      frameCount: 0,
    };
    this.overlayCanvas.hidden = false;
    this.overlayCanvas.style.opacity = "1";
    this.overlayCanvas.dataset.cursorDecorationState = "animating";
    this.overlayCanvas.dataset.cursorDecorationAnimationCount = String(
      Number(this.overlayCanvas.dataset.cursorDecorationAnimationCount ?? "0") + 1,
    );
    this.overlayCanvas.dataset.cursorDecorationFrameCount = "0";
    this.drawActive();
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

  private validRow(row: number, metrics: RendererMetrics): boolean {
    return Number.isInteger(row) && row >= 0 && row < metrics.rows;
  }

  private captureComposite(): HTMLCanvasElement {
    const composite = this.overlayCanvas.ownerDocument.createElement("canvas");
    composite.width = this.baseCanvas.width;
    composite.height = this.baseCanvas.height;
    const context = composite.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D cursor-decoration capture is unavailable");
    }
    context.drawImage(this.baseCanvas, 0, 0);
    if (this.active !== null && !this.overlayCanvas.hidden) {
      context.drawImage(this.overlayCanvas, 0, 0);
    }
    return composite;
  }

  private captureRow(
    source: HTMLCanvasElement,
    row: number,
    metrics: RendererMetrics,
  ): HTMLCanvasElement {
    const top = this.rowTop(row, metrics);
    const bottom = this.rowTop(row + 1, metrics);
    const snapshot = this.overlayCanvas.ownerDocument.createElement("canvas");
    snapshot.width = this.baseCanvas.width;
    snapshot.height = bottom - top;
    const context = snapshot.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D cursor-decoration row capture is unavailable");
    }
    context.drawImage(source, 0, top, source.width, bottom - top, 0, 0, source.width, bottom - top);
    return snapshot;
  }

  private rowTop(row: number, metrics: RendererMetrics): number {
    return Math.round(row * metrics.lineHeight * metrics.pixelRatio);
  }

  private step(timestamp: number): void {
    this.frameHandle = null;
    const active = this.active;
    if (active === null) {
      return;
    }
    this.advance(timestamp);
    active.frameCount += 1;
    this.overlayCanvas.dataset.cursorDecorationFrameCount = String(active.frameCount);
    this.drawActive();
    if (
      Math.abs(active.position - active.targetRow) <= SETTLE_POSITION_EPSILON &&
      Math.abs(active.velocity) <= SETTLE_VELOCITY_EPSILON
    ) {
      this.stopActive();
      return;
    }
    this.frameHandle = this.driver.requestFrame((nextTimestamp) => this.step(nextTimestamp));
  }

  private advance(timestamp: number): void {
    const active = this.active;
    if (active === null) {
      return;
    }
    const deltaSeconds = Math.min(
      MAX_FRAME_DELTA_SECONDS,
      Math.max(0, (timestamp - active.lastTimestamp) / 1_000),
    );
    active.lastTimestamp = timestamp;
    const next = advanceCriticalSpring(
      { position: active.position, velocity: active.velocity },
      active.targetRow,
      deltaSeconds,
      DEFAULT_CURSOR_DECORATION_DURATION_MS,
    );
    active.position = next.position;
    active.velocity = next.velocity;
  }

  private drawActive(): void {
    const active = this.active;
    if (active === null) {
      return;
    }
    const targetTop = this.rowTop(active.targetRow, active.metrics);
    const positionTop = this.rowTop(active.position, active.metrics);
    this.context.save();
    this.context.setTransform(1, 0, 0, 1, 0, 0);
    this.context.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
    this.context.drawImage(active.underlay, 0, targetTop);
    this.context.drawImage(active.source, 0, positionTop);
    this.context.restore();
    this.overlayCanvas.dataset.cursorDecorationPositionRow = active.position.toFixed(4);
    this.overlayCanvas.dataset.cursorDecorationVelocity = active.velocity.toFixed(4);
    this.overlayCanvas.dataset.cursorDecorationOpacity = "1";
  }

  private stopActive(): void {
    if (this.frameHandle !== null) {
      this.driver.cancelFrame(this.frameHandle);
      this.frameHandle = null;
    }
    if (this.active !== null) {
      this.overlayCanvas.dataset.lastCursorDecorationFrameCount = String(this.active.frameCount);
    }
    this.active = null;
    this.context.save();
    this.context.setTransform(1, 0, 0, 1, 0, 0);
    this.context.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
    this.context.restore();
    this.overlayCanvas.hidden = true;
    this.overlayCanvas.style.opacity = "0";
    this.overlayCanvas.dataset.cursorDecorationState = "idle";
    this.overlayCanvas.dataset.cursorDecorationOpacity = "0";
    this.overlayCanvas.dataset.cursorDecorationPositionRow = "0";
    this.overlayCanvas.dataset.cursorDecorationVelocity = "0";
  }
}
