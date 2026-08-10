import { PRIMARY_GRID_ID, type GridCursor } from "./grid";
import type { RendererMetrics } from "./renderer";

export const DEFAULT_SCROLL_ANIMATION_DURATION_MS = 300;

const SETTLE_POSITION_EPSILON = 0.01;
const SETTLE_VELOCITY_EPSILON = 0.1;
const MAX_FRAME_DELTA_SECONDS = 0.1;

export interface GridScrollRegion {
  readonly grid: number;
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly rowDelta: number;
}

export interface GridDamageRegion {
  readonly grid: number;
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

export interface ScrollRedrawDecision {
  readonly flushed: boolean;
  readonly scroll: GridScrollRegion | null;
  readonly damage: readonly GridDamageRegion[];
  readonly cancelAnimation: boolean;
}

export interface SpringState {
  readonly position: number;
  readonly velocity: number;
}

export interface ScrollDrawGeometry {
  readonly clipX: number;
  readonly clipY: number;
  readonly clipWidth: number;
  readonly clipHeight: number;
  readonly translationY: number;
}

interface MutableScrollEffect {
  scroll: GridScrollRegion | null;
  invalid: boolean;
  damage: GridDamageRegion[];
}

interface PendingAnimation {
  readonly source: HTMLCanvasElement;
  readonly scroll: GridScrollRegion;
  readonly target: number;
  readonly velocity: number;
}

interface ActiveAnimation extends PendingAnimation {
  readonly destination: HTMLCanvasElement;
  readonly animateCursor: boolean;
  readonly cursorFinal: GridCursor | null;
  position: number;
  velocity: number;
  cursorOffset: number;
  lastTimestamp: number;
  frameCount: number;
}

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

function emptyEffect(): MutableScrollEffect {
  return { scroll: null, invalid: false, damage: [] };
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function sameRegion(left: GridScrollRegion, right: GridScrollRegion): boolean {
  return (
    left.grid === right.grid &&
    left.top === right.top &&
    left.bottom === right.bottom &&
    left.left === right.left &&
    left.right === right.right
  );
}

function mergeScroll(effect: MutableScrollEffect, scroll: GridScrollRegion): void {
  if (effect.invalid) {
    return;
  }
  if (effect.scroll === null) {
    effect.scroll = scroll;
    return;
  }
  if (!sameRegion(effect.scroll, scroll)) {
    effect.scroll = null;
    effect.invalid = true;
    return;
  }

  const rowDelta = effect.scroll.rowDelta + scroll.rowDelta;
  if (rowDelta === 0 || Math.abs(rowDelta) >= scroll.bottom - scroll.top) {
    effect.scroll = null;
    effect.invalid = true;
    return;
  }
  effect.scroll = { ...effect.scroll, rowDelta };
}

function parsePrimaryScroll(parameters: readonly unknown[]): GridScrollRegion | "invalid" | null {
  const grid = parameters[0];
  if (grid !== PRIMARY_GRID_ID) {
    return null;
  }

  const [top, bottom, left, right, rowDelta, columnDelta] = parameters.slice(1, 7);
  if (
    !isInteger(top) ||
    !isInteger(bottom) ||
    !isInteger(left) ||
    !isInteger(right) ||
    !isInteger(rowDelta) ||
    !isInteger(columnDelta) ||
    top < 0 ||
    left < 0 ||
    bottom <= top ||
    right <= left ||
    rowDelta === 0 ||
    columnDelta !== 0 ||
    Math.abs(rowDelta) >= bottom - top
  ) {
    return "invalid";
  }

  return { grid, top, bottom, left, right, rowDelta };
}

function parsePrimaryDamage(parameters: readonly unknown[]): GridDamageRegion | "invalid" | null {
  const [grid, row, column, cells] = parameters;
  if (grid !== PRIMARY_GRID_ID) {
    return null;
  }
  if (!isInteger(row) || !isInteger(column) || row < 0 || column < 0 || !Array.isArray(cells)) {
    return "invalid";
  }

  let width = 0;
  for (const rawCell of cells) {
    if (!Array.isArray(rawCell) || typeof rawCell[0] !== "string") {
      return "invalid";
    }
    const rawRepeat = rawCell[2];
    const repeat = isInteger(rawRepeat) && rawRepeat > 0 ? rawRepeat : 1;
    width += repeat;
  }
  if (width === 0) {
    return null;
  }
  return {
    grid,
    top: row,
    bottom: row + 1,
    left: column,
    right: column + width,
  };
}

/** Collects redraw effects until Neovim makes them visible with `flush`. */
export class RedrawScrollTracker {
  private pending = emptyEffect();

  public observe(events: readonly unknown[]): ScrollRedrawDecision {
    const committed = emptyEffect();
    let flushed = false;

    for (const rawEvent of events) {
      if (!Array.isArray(rawEvent) || typeof rawEvent[0] !== "string") {
        continue;
      }

      const eventName = rawEvent[0];
      for (let index = 1; index < rawEvent.length; index += 1) {
        const parameters = rawEvent[index];
        if (!Array.isArray(parameters)) {
          continue;
        }

        if (eventName === "flush") {
          flushed = true;
          if (this.pending.invalid) {
            committed.invalid = true;
            committed.scroll = null;
          } else if (this.pending.scroll !== null) {
            mergeScroll(committed, this.pending.scroll);
          } else {
            committed.damage.push(...this.pending.damage);
          }
          this.pending = emptyEffect();
          continue;
        }

        if (eventName === "grid_scroll") {
          const scroll = parsePrimaryScroll(parameters);
          if (scroll === "invalid") {
            this.pending.invalid = true;
            this.pending.scroll = null;
          } else if (scroll !== null) {
            mergeScroll(this.pending, scroll);
          }
          continue;
        }

        if (
          (eventName === "grid_resize" || eventName === "grid_clear" || eventName === "grid_destroy") &&
          parameters[0] === PRIMARY_GRID_ID
        ) {
          this.pending.invalid = true;
          this.pending.scroll = null;
          continue;
        }

        if (eventName === "grid_line") {
          const damage = parsePrimaryDamage(parameters);
          if (damage === "invalid") {
            this.pending.invalid = true;
            this.pending.scroll = null;
          } else if (damage !== null) {
            this.pending.damage.push(damage);
          }
        }
      }
    }

    return {
      flushed,
      scroll: committed.invalid ? null : committed.scroll,
      damage: committed.invalid || committed.scroll !== null ? [] : committed.damage,
      cancelAnimation: committed.invalid,
    };
  }

  public reset(): void {
    this.pending = emptyEffect();
  }
}

/** Advances a critically damped spring toward a fixed target. */
export function advanceCriticalSpring(
  state: SpringState,
  target: number,
  deltaSeconds: number,
  durationMilliseconds = DEFAULT_SCROLL_ANIMATION_DURATION_MS,
): SpringState {
  if (durationMilliseconds <= 0 || deltaSeconds <= 0) {
    return durationMilliseconds <= 0 ? { position: target, velocity: 0 } : state;
  }

  const omega = 4 / (durationMilliseconds / 1_000);
  const displacement = state.position - target;
  const coefficient = state.velocity + omega * displacement;
  const decay = Math.exp(-omega * deltaSeconds);
  return {
    position: target + (displacement + coefficient * deltaSeconds) * decay,
    velocity: (state.velocity - omega * coefficient * deltaSeconds) * decay,
  };
}

export function scrollDrawGeometry(
  scroll: GridScrollRegion,
  metrics: RendererMetrics,
  translationRows: number,
): ScrollDrawGeometry {
  const ratio = metrics.pixelRatio;
  const clipX = Math.round(scroll.left * metrics.cellWidth * ratio);
  const clipRight = Math.round(scroll.right * metrics.cellWidth * ratio);
  const clipY = Math.round(scroll.top * metrics.lineHeight * ratio);
  const clipBottom = Math.round(scroll.bottom * metrics.lineHeight * ratio);
  return {
    clipX,
    clipY,
    clipWidth: clipRight - clipX,
    clipHeight: clipBottom - clipY,
    translationY: Math.round(translationRows * metrics.lineHeight * ratio),
  };
}

function validForMetrics(scroll: GridScrollRegion, metrics: RendererMetrics): boolean {
  return (
    scroll.grid === PRIMARY_GRID_ID &&
    scroll.top >= 0 &&
    scroll.left >= 0 &&
    scroll.bottom <= metrics.rows &&
    scroll.right <= metrics.columns &&
    scroll.bottom > scroll.top &&
    scroll.right > scroll.left &&
    Math.abs(scroll.rowDelta) < scroll.bottom - scroll.top
  );
}

export class CanvasScrollAnimator {
  private readonly context: CanvasRenderingContext2D;
  private readonly driver: AnimationDriver;
  private pending: PendingAnimation | null = null;
  private active: ActiveAnimation | null = null;
  private frameHandle: number | null = null;
  private reducedMotion = false;
  private hasRenderedFrame = false;

  public get hasPendingAnimation(): boolean {
    return this.pending !== null;
  }

  public constructor(
    private readonly baseCanvas: HTMLCanvasElement,
    private readonly overlayCanvas: HTMLCanvasElement,
    private readonly cursorCanvas: HTMLCanvasElement | null = null,
    driver: AnimationDriver = DEFAULT_DRIVER,
  ) {
    const context = overlayCanvas.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D scroll rendering is unavailable");
    }
    this.context = context;
    this.driver = driver;
    this.overlayCanvas.hidden = true;
    this.overlayCanvas.dataset.scrollState = "idle";
    this.overlayCanvas.dataset.scrollOffset = "0";
    this.overlayCanvas.dataset.scrollTranslationY = "0";
    this.overlayCanvas.dataset.scrollIncomingTranslationY = "0";
    this.overlayCanvas.dataset.scrollAnimationCount = "0";
    this.overlayCanvas.dataset.scrollFrameCount = "0";
    this.overlayCanvas.dataset.lastScrollFrameCount = "0";
    this.overlayCanvas.dataset.scrollCursorOffset = "0";
    this.overlayCanvas.dataset.reducedMotion = "false";
  }

  public resize(): void {
    const changed =
      this.overlayCanvas.width !== this.baseCanvas.width || this.overlayCanvas.height !== this.baseCanvas.height;
    if (!changed) {
      return;
    }
    this.cancel();
    this.overlayCanvas.width = this.baseCanvas.width;
    this.overlayCanvas.height = this.baseCanvas.height;
    this.hasRenderedFrame = false;
  }

  public setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced;
    this.overlayCanvas.dataset.reducedMotion = String(reduced);
    if (reduced) {
      this.cancel();
    }
  }

  /** Cancels only when an ordinary redraw overlaps the animated viewport. */
  public invalidate(damage: readonly GridDamageRegion[]): void {
    const animation = this.pending ?? this.active;
    if (
      animation !== null &&
      damage.some(
        (region) =>
          region.grid === animation.scroll.grid &&
          region.top < animation.scroll.bottom &&
          region.bottom > animation.scroll.top &&
          region.left < animation.scroll.right &&
          region.right > animation.scroll.left,
      )
    ) {
      this.cancel();
    }
  }

  /** Captures the current visual before the authoritative grid is mutated. */
  public prepare(scroll: GridScrollRegion, metrics: RendererMetrics): boolean {
    if (this.reducedMotion || !this.hasRenderedFrame || !validForMetrics(scroll, metrics)) {
      this.cancel();
      return false;
    }

    if (this.pending !== null) {
      if (!sameRegion(this.pending.scroll, scroll)) {
        this.cancel();
        return false;
      }
      const rowDelta = this.pending.scroll.rowDelta + scroll.rowDelta;
      const target = this.pending.target - scroll.rowDelta;
      if (
        rowDelta === 0 ||
        Math.abs(rowDelta) >= scroll.bottom - scroll.top ||
        Math.abs(target) >= scroll.bottom - scroll.top
      ) {
        this.cancel();
        return false;
      }
      this.pending = {
        ...this.pending,
        scroll: { ...scroll, rowDelta },
        target,
      };
      this.overlayCanvas.dataset.scrollState = "pending";
      return true;
    }

    const active = this.active;
    let source: HTMLCanvasElement;
    let target = -scroll.rowDelta;
    let velocity = 0;
    if (active !== null && sameRegion(active.scroll, scroll)) {
      source = this.captureComposite();
      target += active.target - active.position;
      velocity = active.velocity;
      this.stopActive(false);
    } else {
      if (active !== null) {
        this.stopActive(true);
      }
      source = this.captureComposite();
    }
    if (Math.abs(target) >= scroll.bottom - scroll.top) {
      this.cancel();
      return false;
    }
    this.pending = { source, scroll, target, velocity };
    this.overlayCanvas.dataset.scrollState = "pending";
    return true;
  }

  /** Starts a prepared transition after the final grid has been painted. */
  public commit(metrics: RendererMetrics, cursor: GridCursor | null = null): void {
    const pending = this.pending;
    this.pending = null;
    const canAnimate =
      pending !== null &&
      this.hasRenderedFrame &&
      !this.reducedMotion &&
      validForMetrics(pending.scroll, metrics) &&
      pending.source.width === this.baseCanvas.width &&
      pending.source.height === this.baseCanvas.height;
    this.hasRenderedFrame = true;

    if (pending === null) {
      if (this.active !== null && !this.sameCursor(this.active.cursorFinal, this.primaryCursor(cursor))) {
        this.stopActive(true);
      }
      return;
    }
    if (!canAnimate) {
      this.stopActive(true);
      return;
    }

    const animationCount = Number(this.overlayCanvas.dataset.scrollAnimationCount ?? "0") + 1;
    const cursorFinal = this.primaryCursor(cursor);
    const animateCursor =
      cursorFinal !== null && cursorFinal.row >= pending.scroll.top && cursorFinal.row < pending.scroll.bottom;
    this.active = {
      ...pending,
      destination: this.captureBase(),
      animateCursor,
      cursorFinal,
      position: 0,
      velocity: pending.velocity,
      cursorOffset: animateCursor ? -pending.target : 0,
      lastTimestamp: this.driver.now(),
      frameCount: 0,
    };
    this.overlayCanvas.hidden = false;
    this.overlayCanvas.dataset.scrollAnimationCount = String(animationCount);
    this.overlayCanvas.dataset.scrollFrameCount = "0";
    this.overlayCanvas.dataset.lastScrollRowDelta = String(pending.scroll.rowDelta);
    this.drawActive(metrics);
    this.overlayCanvas.dataset.scrollState = "animating";
    this.frameHandle = this.driver.requestFrame((timestamp) => this.step(timestamp, metrics));
  }

  public cancel(): void {
    this.pending = null;
    this.stopActive(true);
  }

  public destroy(): void {
    this.cancel();
  }

  private captureComposite(): HTMLCanvasElement {
    const source = this.captureBase();
    const context = source.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D scroll capture is unavailable");
    }
    if (!this.overlayCanvas.hidden) {
      context.drawImage(this.overlayCanvas, 0, 0);
    }
    return source;
  }

  private captureBase(): HTMLCanvasElement {
    const source = this.overlayCanvas.ownerDocument.createElement("canvas");
    source.width = this.baseCanvas.width;
    source.height = this.baseCanvas.height;
    const context = source.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D scroll capture is unavailable");
    }
    context.drawImage(this.baseCanvas, 0, 0);
    return source;
  }

  private step(timestamp: number, metrics: RendererMetrics): void {
    this.frameHandle = null;
    const active = this.active;
    if (active === null) {
      return;
    }

    const deltaSeconds = Math.min(MAX_FRAME_DELTA_SECONDS, Math.max(0, (timestamp - active.lastTimestamp) / 1_000));
    active.lastTimestamp = timestamp;
    const next = advanceCriticalSpring(active, active.target, deltaSeconds);
    active.position = next.position;
    active.velocity = next.velocity;
    active.frameCount += 1;
    this.drawActive(metrics);

    if (
      Math.abs(active.position - active.target) <= SETTLE_POSITION_EPSILON &&
      Math.abs(active.velocity) <= SETTLE_VELOCITY_EPSILON
    ) {
      this.stopActive(true);
      return;
    }
    this.frameHandle = this.driver.requestFrame((nextTimestamp) => this.step(nextTimestamp, metrics));
  }

  private drawActive(metrics: RendererMetrics): void {
    const active = this.active;
    if (active === null) {
      return;
    }
    const geometry = scrollDrawGeometry(active.scroll, metrics, active.position);
    const incomingGeometry = scrollDrawGeometry(active.scroll, metrics, active.position - active.target);
    const context = this.context;
    context.save();
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
    context.beginPath();
    context.rect(geometry.clipX, geometry.clipY, geometry.clipWidth, geometry.clipHeight);
    context.clip();
    context.drawImage(
      active.source,
      geometry.clipX,
      geometry.clipY,
      geometry.clipWidth,
      geometry.clipHeight,
      geometry.clipX,
      geometry.clipY + geometry.translationY,
      geometry.clipWidth,
      geometry.clipHeight,
    );
    context.drawImage(
      active.destination,
      incomingGeometry.clipX,
      incomingGeometry.clipY,
      incomingGeometry.clipWidth,
      incomingGeometry.clipHeight,
      incomingGeometry.clipX,
      incomingGeometry.clipY + incomingGeometry.translationY,
      incomingGeometry.clipWidth,
      incomingGeometry.clipHeight,
    );
    context.restore();
    if (active.animateCursor && active.cursorFinal !== null) {
      const cursorVisualRow = active.cursorFinal.row + active.position - active.target;
      const clampedCursorRow = Math.max(active.scroll.top, Math.min(active.scroll.bottom - 1, cursorVisualRow));
      active.cursorOffset = clampedCursorRow - active.cursorFinal.row;
    } else {
      active.cursorOffset = 0;
    }
    this.setCursorOffset(active.cursorOffset, metrics);
    this.overlayCanvas.dataset.scrollOffset = active.position.toFixed(4);
    this.overlayCanvas.dataset.scrollTranslationY = String(geometry.translationY);
    this.overlayCanvas.dataset.scrollIncomingTranslationY = String(incomingGeometry.translationY);
    this.overlayCanvas.dataset.scrollFrameCount = String(active.frameCount);
    this.overlayCanvas.dataset.scrollCursorOffset = active.cursorOffset.toFixed(4);
  }

  private stopActive(resetVelocity: boolean): void {
    if (this.frameHandle !== null) {
      this.driver.cancelFrame(this.frameHandle);
      this.frameHandle = null;
    }
    if (this.active !== null) {
      this.overlayCanvas.dataset.lastScrollFrameCount = String(this.active.frameCount);
    }
    this.active = null;
    this.context.save();
    this.context.setTransform(1, 0, 0, 1, 0, 0);
    this.context.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
    this.context.restore();
    this.overlayCanvas.hidden = true;
    this.overlayCanvas.dataset.scrollState = "idle";
    this.overlayCanvas.dataset.scrollOffset = "0";
    this.overlayCanvas.dataset.scrollTranslationY = "0";
    this.overlayCanvas.dataset.scrollIncomingTranslationY = "0";
    this.overlayCanvas.dataset.scrollFrameCount = "0";
    if (resetVelocity) {
      this.pending = null;
      this.setCursorOffset(0);
    }
  }

  private primaryCursor(cursor: GridCursor | null): GridCursor | null {
    return cursor?.grid === PRIMARY_GRID_ID ? cursor : null;
  }

  private sameCursor(left: GridCursor | null, right: GridCursor | null): boolean {
    return (
      left === right ||
      (left !== null &&
        right !== null &&
        left.grid === right.grid &&
        left.row === right.row &&
        left.column === right.column)
    );
  }

  private setCursorOffset(rows: number, metrics?: RendererMetrics): void {
    if (this.cursorCanvas === null) {
      return;
    }
    if (rows === 0 || metrics === undefined) {
      this.cursorCanvas.style.transform = "";
      this.overlayCanvas.dataset.scrollCursorOffset = "0";
      return;
    }
    const y = Math.round(rows * metrics.lineHeight * metrics.pixelRatio) / metrics.pixelRatio;
    this.cursorCanvas.style.transform = `translateY(${String(y)}px)`;
  }
}
