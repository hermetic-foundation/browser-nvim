import type { NvimUiSnapshot } from "./grid";
import type { ResolvedGridLayout } from "./layout";
import { RenderedLineRing, type AnimatedLineView } from "./line_history";
import { advanceCriticalSpring } from "./animation";

export const DEFAULT_SCROLL_ANIMATION_DURATION_MS = 300;

const SETTLE_POSITION_EPSILON = 0.01;
const SETTLE_VELOCITY_EPSILON = 0.1;
const MINIMUM_MAX_FRAME_DELTA_SECONDS = 1 / 30;
const MAXIMUM_MAX_FRAME_DELTA_SECONDS = 0.1;
const MINIMUM_MAXIMUM_LAG_ROWS = 4;
const MAXIMUM_MAXIMUM_LAG_ROWS = 32;

interface AnimationDriver {
  readonly now: () => number;
  readonly requestFrame: (callback: FrameRequestCallback) => number;
  readonly cancelFrame: (handle: number) => void;
}

interface WindowLineState {
  readonly grid: number;
  readonly history: RenderedLineRing;
  position: number;
  velocity: number;
}

export interface LineScrollDiagnostics {
  readonly animating: boolean;
  readonly animationCount: number;
  readonly frameCount: number;
  readonly lastFrameCount: number;
  readonly positions: ReadonlyMap<number, number>;
  readonly lastDeltas: ReadonlyMap<number, number>;
  readonly lastResetGrids: readonly number[];
  readonly reducedMotion: boolean;
  readonly velocities: ReadonlyMap<number, number>;
}

const DEFAULT_DRIVER: AnimationDriver = {
  now: () => performance.now(),
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
};

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function maximumLagForHeight(height: number): number {
  return Math.max(
    MINIMUM_MAXIMUM_LAG_ROWS,
    Math.min(MAXIMUM_MAXIMUM_LAG_ROWS, Math.ceil(height / 2)),
  );
}

/** Keeps large catch-up jumps visible without making small motions linger on slow canvases. */
function maximumFrameDeltaForDistance(distance: number): number {
  const largeMotionRatio = Math.max(0, Math.min(1, (distance - 1) / 3));
  return (
    MAXIMUM_MAX_FRAME_DELTA_SECONDS -
    largeMotionRatio * (MAXIMUM_MAX_FRAME_DELTA_SECONDS - MINIMUM_MAX_FRAME_DELTA_SECONDS)
  );
}

/** Extracts one semantic delta per multigrid window, falling back to exact full-inner-grid copies. */
export function multigridScrollDeltas(
  events: readonly unknown[],
  layouts: readonly ResolvedGridLayout[],
): ReadonlyMap<number, number> {
  const semantic = new Map<number, number>();
  const exact = new Map<number, number>();
  const layoutsByGrid = new Map(layouts.map((layout) => [layout.grid, layout]));

  for (const rawEvent of events) {
    if (!Array.isArray(rawEvent) || typeof rawEvent[0] !== "string") {
      continue;
    }
    for (let index = 1; index < rawEvent.length; index += 1) {
      const parameters = rawEvent[index];
      if (!Array.isArray(parameters)) {
        continue;
      }
      if (rawEvent[0] === "win_viewport") {
        const grid = parameters[0];
        const delta = parameters[7];
        if (integer(grid) && integer(delta) && delta !== 0 && layoutsByGrid.has(grid)) {
          semantic.set(grid, (semantic.get(grid) ?? 0) + delta);
        }
      } else if (rawEvent[0] === "grid_scroll") {
        const [grid, top, bottom, left, right, rows, columns] = parameters;
        const layout = integer(grid) ? layoutsByGrid.get(grid) : undefined;
        if (
          layout !== undefined &&
          integer(top) &&
          integer(bottom) &&
          integer(left) &&
          integer(right) &&
          integer(rows) &&
          columns === 0 &&
          rows !== 0 &&
          top === layout.margins.top &&
          bottom === layout.height - layout.margins.bottom &&
          left === layout.margins.left &&
          right === layout.width - layout.margins.right
        ) {
          exact.set(grid, (exact.get(grid) ?? 0) + rows);
        }
      }
    }
  }

  for (const [grid, delta] of exact) {
    if (!semantic.has(grid)) {
      semantic.set(grid, delta);
    }
  }
  return semantic;
}

/** Coordinates bounded per-window row history with one shared animation clock. */
export class LineScrollAnimator {
  private readonly states = new Map<number, WindowLineState>();
  private readonly driver: AnimationDriver;
  private frameHandle: number | null = null;
  private lastTimestamp = 0;
  private reducedMotion = false;
  private animationCount = 0;
  private frameCount = 0;
  private lastFrameCount = 0;
  private lastDeltas: ReadonlyMap<number, number> = new Map();
  private lastResetGrids: readonly number[] = [];

  public constructor(
    private readonly onFrame: (timestamp?: number) => void,
    driver: AnimationDriver = DEFAULT_DRIVER,
  ) {
    this.driver = driver;
  }

  public synchronize(
    snapshot: NvimUiSnapshot,
    events: readonly unknown[],
    layouts: readonly ResolvedGridLayout[],
  ): void {
    const wasMoving = this.hasMotion();
    const deltas = multigridScrollDeltas(events, layouts);
    const resetGrids: number[] = [];
    const live = new Set<number>();

    for (const layout of layouts) {
      if (layout.kind === "root" || layout.kind === "external") {
        continue;
      }
      const grid = snapshot.grids.get(layout.grid);
      if (grid === undefined) {
        continue;
      }
      const top = layout.margins.top;
      const bottom = grid.height - layout.margins.bottom;
      const rows = grid.rows.slice(top, bottom);
      if (rows.length === 0) {
        continue;
      }
      live.add(layout.grid);
      const maximumLag = maximumLagForHeight(rows.length);
      let state = this.states.get(layout.grid);
      if (state === undefined) {
        const history = new RenderedLineRing(rows.length, maximumLag);
        history.reset(rows);
        state = { grid: layout.grid, history, position: 0, velocity: 0 };
        this.states.set(layout.grid, state);
      } else {
        const delta = deltas.get(layout.grid) ?? 0;
        const result = state.history.sync(rows, delta, maximumLag);
        if (result.reset || this.reducedMotion) {
          if (result.reset) {
            resetGrids.push(layout.grid);
          }
          state.position = 0;
          state.velocity = 0;
        } else {
          state.position = Math.max(
            -state.history.maximumLag,
            Math.min(state.history.maximumLag, state.position - result.retainedDelta),
          );
        }
      }
    }
    // Redraw batches which only update decorations frequently arrive directly
    // after the viewport batch. Keep the latest target change visible for the
    // whole spring burst instead of replacing it with an empty diagnostic.
    if (deltas.size > 0) {
      this.lastDeltas = deltas;
    }
    this.lastResetGrids = resetGrids;

    for (const grid of this.states.keys()) {
      if (!live.has(grid)) {
        this.states.delete(grid);
      }
    }
    if (this.hasMotion()) {
      if (!wasMoving) {
        this.animationCount += 1;
        this.frameCount = 0;
      }
      this.startFrameClock();
    } else {
      this.stopFrameClock();
    }
  }

  public views(): ReadonlyMap<number, AnimatedLineView> {
    const views = new Map<number, AnimatedLineView>();
    for (const state of this.states.values()) {
      if (state.position !== 0) {
        views.set(state.grid, {
          position: state.position,
          rows: state.history.visibleRows(state.position),
        });
      }
    }
    return views;
  }

  public viewportOffsetRows(grid: number): number {
    return -(this.states.get(grid)?.position ?? 0);
  }

  public diagnostics(): LineScrollDiagnostics {
    return {
      animating: this.hasMotion(),
      animationCount: this.animationCount,
      frameCount: this.frameCount,
      lastFrameCount: this.lastFrameCount,
      positions: new Map([...this.states].map(([grid, state]) => [grid, state.position])),
      lastDeltas: this.lastDeltas,
      lastResetGrids: this.lastResetGrids,
      reducedMotion: this.reducedMotion,
      velocities: new Map([...this.states].map(([grid, state]) => [grid, state.velocity])),
    };
  }

  public setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced;
    if (reduced) {
      this.snap();
    } else {
      this.onFrame();
    }
  }

  public snap(): void {
    if (this.frameCount > 0) {
      this.lastFrameCount = this.frameCount;
    }
    this.frameCount = 0;
    for (const state of this.states.values()) {
      state.position = 0;
      state.velocity = 0;
    }
    this.stopFrameClock();
    this.onFrame();
  }

  public reset(): void {
    this.states.clear();
    this.frameCount = 0;
    this.lastFrameCount = 0;
    this.lastDeltas = new Map();
    this.lastResetGrids = [];
    this.stopFrameClock();
    this.onFrame();
  }

  private hasMotion(): boolean {
    return [...this.states.values()].some(
      (state) =>
        Math.abs(state.position) > SETTLE_POSITION_EPSILON ||
        Math.abs(state.velocity) > SETTLE_VELOCITY_EPSILON,
    );
  }

  private startFrameClock(): void {
    if (this.frameHandle !== null) {
      return;
    }
    this.lastTimestamp = this.driver.now();
    this.frameHandle = this.driver.requestFrame((timestamp) => this.step(timestamp));
  }

  private stopFrameClock(): void {
    if (this.frameHandle !== null) {
      this.driver.cancelFrame(this.frameHandle);
      this.frameHandle = null;
    }
  }

  private step(timestamp: number): void {
    this.frameHandle = null;
    const elapsedSeconds = Math.max(0, (timestamp - this.lastTimestamp) / 1_000);
    this.lastTimestamp = timestamp;
    this.frameCount += 1;
    for (const state of this.states.values()) {
      const distance = Math.abs(state.position);
      const deltaSeconds = Math.min(elapsedSeconds, maximumFrameDeltaForDistance(distance));
      const catchUpFactor = Math.min(2.5, 1 + distance / 4);
      const next = advanceCriticalSpring(
        state,
        0,
        deltaSeconds,
        DEFAULT_SCROLL_ANIMATION_DURATION_MS / catchUpFactor,
      );
      state.position = next.position;
      state.velocity = next.velocity;
      if (
        Math.abs(state.position) <= SETTLE_POSITION_EPSILON &&
        Math.abs(state.velocity) <= SETTLE_VELOCITY_EPSILON
      ) {
        state.position = 0;
        state.velocity = 0;
      }
    }
    const moving = this.hasMotion();
    if (!moving) {
      this.lastFrameCount = this.frameCount;
      this.frameCount = 0;
    }
    this.onFrame(timestamp);
    if (moving) {
      this.frameHandle = this.driver.requestFrame((nextTimestamp) => this.step(nextTimestamp));
    }
  }
}
