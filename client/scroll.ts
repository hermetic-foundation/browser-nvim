import { PRIMARY_GRID_ID, type GridCursor } from "./grid";
import type { RendererMetrics } from "./renderer";

export const DEFAULT_SCROLL_ANIMATION_DURATION_MS = 300;

const SETTLE_POSITION_EPSILON = 0.01;
const SETTLE_VELOCITY_EPSILON = 0.1;
const MAX_FRAME_DELTA_SECONDS = 0.1;
const MIN_SEMANTIC_VIEWPORT_WIDTH_RATIO = 0.75;
const VIEWPORT_GEOMETRY_BLOCKED_MARKER = "browser.nvim.viewport-geometry-blocked";
const VIEWPORT_GEOMETRY_MARKER = "browser.nvim.viewport-geometry";
const WHEEL_VIEWPORT_GEOMETRY_MARKER = "browser.nvim.wheel-viewport-geometry";

export interface GridScrollRegion {
  readonly grid: number;
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly rowDelta: number;
  readonly stationaryRegions?: readonly GridDamageRegion[];
  readonly cursorDecorationRegions?: readonly GridDamageRegion[];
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

export interface ScrollIncomingDrawGeometry {
  readonly sourceY: number;
  readonly height: number;
  readonly destinationY: number;
  readonly translationY: number;
  readonly targetTranslationY: number;
}

export interface ScrollStationaryShadowDrawGeometry {
  readonly sourceX: number;
  readonly sourceY: number;
  readonly width: number;
  readonly height: number;
  readonly destinationX: number;
  readonly destinationY: number;
}

interface MutableScrollEffect {
  scroll: GridScrollRegion | null;
  semanticScrollDelta: number | null;
  semanticScrollCount: number;
  semanticGeometryBlocked: boolean;
  semanticGeometry: ViewportGeometry | null;
  semanticWheelFallback: boolean;
  cursorRow: number | null | undefined;
  invalid: boolean;
  damage: GridDamageRegion[];
}

interface ViewportGeometry extends GridDamageRegion {
  readonly stationaryRegions: readonly GridDamageRegion[];
}

interface PendingAnimation {
  readonly source: HTMLCanvasElement;
  readonly scroll: GridScrollRegion;
  readonly maskRegions: readonly GridDamageRegion[];
  readonly target: number;
  readonly velocity: number;
  position: number;
}

interface ActiveAnimation extends PendingAnimation {
  destination: HTMLCanvasElement;
  stationaryFill: HTMLCanvasElement;
  velocity: number;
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
  return {
    scroll: null,
    semanticScrollDelta: null,
    semanticScrollCount: 0,
    semanticGeometryBlocked: false,
    semanticGeometry: null,
    semanticWheelFallback: false,
    cursorRow: undefined,
    invalid: false,
    damage: [],
  };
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

function mergedStationaryRegions(
  left: GridScrollRegion,
  right: GridScrollRegion,
): readonly GridDamageRegion[] {
  const regions = new Map<string, GridDamageRegion>();
  for (const region of [...(left.stationaryRegions ?? []), ...(right.stationaryRegions ?? [])]) {
    regions.set(
      `${String(region.grid)}:${String(region.top)}:${String(region.bottom)}:${String(region.left)}:${String(region.right)}`,
      region,
    );
  }
  return [...regions.values()].sort(
    (leftRegion, rightRegion) =>
      leftRegion.grid - rightRegion.grid ||
      leftRegion.top - rightRegion.top ||
      leftRegion.bottom - rightRegion.bottom ||
      leftRegion.left - rightRegion.left ||
      leftRegion.right - rightRegion.right,
  );
}

function mergedCursorDecorationRegions(
  left: GridScrollRegion,
  right: GridScrollRegion,
): readonly GridDamageRegion[] {
  const regions = new Map<string, GridDamageRegion>();
  for (const region of [
    ...(left.cursorDecorationRegions ?? []),
    ...(right.cursorDecorationRegions ?? []),
  ]) {
    regions.set(
      `${String(region.grid)}:${String(region.top)}:${String(region.bottom)}:${String(region.left)}:${String(region.right)}`,
      region,
    );
  }
  return [...regions.values()].sort(
    (leftRegion, rightRegion) =>
      leftRegion.grid - rightRegion.grid ||
      leftRegion.top - rightRegion.top ||
      leftRegion.bottom - rightRegion.bottom ||
      leftRegion.left - rightRegion.left ||
      leftRegion.right - rightRegion.right,
  );
}

function withMergedCursorDecorationRegions(
  scroll: GridScrollRegion,
  other: GridScrollRegion,
): GridScrollRegion {
  const cursorDecorationRegions = mergedCursorDecorationRegions(scroll, other);
  return cursorDecorationRegions.length === 0 ? scroll : { ...scroll, cursorDecorationRegions };
}

function normalizedStationaryRegions(
  regions: readonly GridDamageRegion[],
): readonly GridDamageRegion[] {
  const spansByGridRow = new Map<string, { grid: number; row: number; spans: Array<{ left: number; right: number }> }>();
  for (const region of regions) {
    for (let row = region.top; row < region.bottom; row += 1) {
      const key = `${String(region.grid)}:${String(row)}`;
      const entry = spansByGridRow.get(key) ?? { grid: region.grid, row, spans: [] };
      entry.spans.push({ left: region.left, right: region.right });
      spansByGridRow.set(key, entry);
    }
  }

  const rows: GridDamageRegion[] = [];
  for (const entry of [...spansByGridRow.values()].sort(
    (left, right) => left.grid - right.grid || left.row - right.row,
  )) {
    entry.spans.sort((left, right) => left.left - right.left || left.right - right.right);
    let merged: { left: number; right: number } | null = null;
    for (const span of entry.spans) {
      if (merged === null) {
        merged = { ...span };
      } else if (span.left <= merged.right) {
        merged.right = Math.max(merged.right, span.right);
      } else {
        rows.push({ grid: entry.grid, top: entry.row, bottom: entry.row + 1, ...merged });
        merged = { ...span };
      }
    }
    if (merged !== null) {
      rows.push({ grid: entry.grid, top: entry.row, bottom: entry.row + 1, ...merged });
    }
  }

  const normalized: GridDamageRegion[] = [];
  for (const row of rows) {
    const prior = normalized.at(-1);
    if (
      prior !== undefined &&
      prior.grid === row.grid &&
      prior.bottom === row.top &&
      prior.left === row.left &&
      prior.right === row.right
    ) {
      normalized[normalized.length - 1] = { ...prior, bottom: row.bottom };
    } else {
      normalized.push(row);
    }
  }
  return normalized;
}

function withMergedStationaryRegions(
  scroll: GridScrollRegion,
  other: GridScrollRegion,
): GridScrollRegion {
  const stationaryRegions = mergedStationaryRegions(scroll, other);
  const viewport = {
    grid: scroll.grid,
    top: scroll.top,
    bottom: scroll.bottom,
    left: scroll.left,
    right: scroll.right,
    rowDelta: scroll.rowDelta,
  };
  return stationaryRegions.length === 0 ? viewport : { ...viewport, stationaryRegions };
}

function cursorInScrollRegion(cursor: GridCursor | null, scroll: GridScrollRegion): boolean {
  const insideViewport =
    cursor?.grid === scroll.grid &&
    cursor.row >= scroll.top &&
    cursor.row < scroll.bottom &&
    cursor.column >= scroll.left &&
    cursor.column < scroll.right;
  return (
    insideViewport &&
    !(scroll.stationaryRegions ?? []).some(
      (region) =>
        cursor !== null &&
        cursor.row >= region.top &&
        cursor.row < region.bottom &&
        cursor.column >= region.left &&
        cursor.column < region.right,
    )
  );
}

function cursorDecorationDamageRegions(
  damage: readonly GridDamageRegion[],
  scroll: GridScrollRegion,
  cursorRows: readonly (number | null)[],
): readonly GridDamageRegion[] {
  const minimumWidth = (scroll.right - scroll.left) * MIN_SEMANTIC_VIEWPORT_WIDTH_RATIO;
  return [...new Set(cursorRows)]
    .filter((row): row is number => row !== null && row >= scroll.top && row < scroll.bottom)
    .filter((row) =>
      damage.some(
        (region) =>
          region.grid === scroll.grid &&
          region.top <= row &&
          region.bottom > row &&
          Math.min(scroll.right, region.right) - Math.max(scroll.left, region.left) >= minimumWidth,
      ),
    )
    .map((row) => ({
      grid: scroll.grid,
      top: row,
      bottom: row + 1,
      left: scroll.left,
      right: scroll.right,
    }));
}

function exactScrollWithStationaryRegions(
  effect: MutableScrollEffect,
  scroll: GridScrollRegion,
): GridScrollRegion {
  const geometry = effect.semanticGeometry;
  if (
    effect.semanticScrollCount !== 1 ||
    effect.semanticScrollDelta !== scroll.rowDelta ||
    geometry === null ||
    geometry.top !== scroll.top ||
    geometry.bottom !== scroll.bottom ||
    geometry.left !== scroll.left ||
    geometry.right !== scroll.right ||
    geometry.stationaryRegions.length === 0
  ) {
    return scroll;
  }
  return { ...scroll, stationaryRegions: geometry.stationaryRegions };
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
  effect.scroll = {
    ...withMergedStationaryRegions(effect.scroll, scroll),
    rowDelta,
  };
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

function inferPrimaryViewportScroll(
  damage: readonly GridDamageRegion[],
  columns: number | null,
  rows: number | null,
  previousCursorRow: number | null,
  cursorRow: number | null,
  rowDelta: number,
): GridScrollRegion | null {
  if (columns === null || rows === null || columns <= 0 || rows <= 0) {
    return null;
  }

  const damagedRows = new Set<number>();
  const wideDamageRows = new Set<number>();
  const minimumWideDamage = Math.ceil(columns * MIN_SEMANTIC_VIEWPORT_WIDTH_RATIO);
  for (const region of damage) {
    if (
      region.grid !== PRIMARY_GRID_ID ||
      region.top < 0 ||
      region.bottom > rows ||
      region.bottom <= region.top ||
      region.left < 0 ||
      region.right > columns ||
      region.right <= region.left
    ) {
      return null;
    }
    for (let row = region.top; row < region.bottom; row += 1) {
      damagedRows.add(row);
      if (region.right - region.left >= minimumWideDamage) {
        wideDamageRows.add(row);
      }
    }
  }

  const orderedRows = [...damagedRows].sort((left, right) => left - right);
  let bestStart = -1;
  let bestLength = 0;
  let bestIsTied = false;
  let runStart = -1;
  let previousRow = -2;

  const considerRun = (start: number, end: number): void => {
    const length = end - start + 1;
    if (length > bestLength) {
      bestStart = start;
      bestLength = length;
      bestIsTied = false;
    } else if (length === bestLength) {
      bestIsTied = true;
    }
  };

  for (const row of orderedRows) {
    if (row !== previousRow + 1) {
      if (runStart >= 0) {
        considerRun(runStart, previousRow);
      }
      runStart = row;
    }
    previousRow = row;
  }
  if (runStart >= 0) {
    considerRun(runStart, previousRow);
  }

  if (
    bestStart < 0 ||
    bestIsTied ||
    ![previousCursorRow, cursorRow].some(
      (row) => row !== null && row >= bestStart && row < bestStart + bestLength,
    ) ||
    wideDamageRows.size !== 1 ||
    ![previousCursorRow, cursorRow].some((row) => row !== null && wideDamageRows.has(row)) ||
    Math.abs(rowDelta) >= bestLength
  ) {
    return null;
  }
  return {
    grid: PRIMARY_GRID_ID,
    top: bestStart,
    bottom: bestStart + bestLength,
    left: 0,
    right: columns,
    rowDelta,
  };
}

function parseViewportGeometry(
  parameters: readonly unknown[],
): ViewportGeometry | "blocked" | "invalid" | null {
  if (parameters[8] === VIEWPORT_GEOMETRY_BLOCKED_MARKER) {
    return "blocked";
  }
  if (
    parameters[8] !== VIEWPORT_GEOMETRY_MARKER &&
    parameters[8] !== WHEEL_VIEWPORT_GEOMETRY_MARKER
  ) {
    return null;
  }
  const [top, bottom, left, right, rawStationaryRegions] = parameters.slice(9, 14);
  if (
    !isInteger(top) ||
    !isInteger(bottom) ||
    !isInteger(left) ||
    !isInteger(right) ||
    top < 0 ||
    left < 0 ||
    bottom <= top ||
    right <= left ||
    !Array.isArray(rawStationaryRegions)
  ) {
    return "invalid";
  }
  const stationaryRegions = new Map<string, GridDamageRegion>();
  for (const rawRegion of rawStationaryRegions) {
    if (!Array.isArray(rawRegion) || rawRegion.length !== 4) {
      return "invalid";
    }
    const [regionTop, regionBottom, regionLeft, regionRight] = rawRegion;
    if (
      !isInteger(regionTop) ||
      !isInteger(regionBottom) ||
      !isInteger(regionLeft) ||
      !isInteger(regionRight) ||
      regionTop < top ||
      regionBottom > bottom ||
      regionLeft < left ||
      regionRight > right ||
      regionBottom <= regionTop ||
      regionRight <= regionLeft
    ) {
      return "invalid";
    }
    const region = {
      grid: PRIMARY_GRID_ID,
      top: regionTop,
      bottom: regionBottom,
      left: regionLeft,
      right: regionRight,
    };
    stationaryRegions.set(
      `${String(regionTop)}:${String(regionBottom)}:${String(regionLeft)}:${String(regionRight)}`,
      region,
    );
  }
  const normalizedRegions = [...stationaryRegions.values()].sort(
    (leftRegion, rightRegion) =>
      leftRegion.top - rightRegion.top ||
      leftRegion.bottom - rightRegion.bottom ||
      leftRegion.left - rightRegion.left ||
      leftRegion.right - rightRegion.right,
  );
  return {
    grid: PRIMARY_GRID_ID,
    top,
    bottom,
    left,
    right,
    stationaryRegions: normalizedRegions,
  };
}

function scrollFromViewportGeometry(
  geometry: ViewportGeometry,
  columns: number | null,
  rows: number | null,
  rowDelta: number,
): GridScrollRegion | null {
  if (
    columns === null ||
    rows === null ||
    geometry.grid !== PRIMARY_GRID_ID ||
    geometry.top < 0 ||
    geometry.left < 0 ||
    geometry.bottom > rows ||
    geometry.right > columns ||
    Math.abs(rowDelta) >= geometry.bottom - geometry.top
  ) {
    return null;
  }
  const { stationaryRegions, ...region } = geometry;
  return stationaryRegions.length === 0
    ? { ...region, rowDelta }
    : { ...region, rowDelta, stationaryRegions };
}

/** Collects redraw effects until Neovim makes them visible with `flush`. */
export class RedrawScrollTracker {
  private pending = emptyEffect();
  private primaryColumns: number | null = null;
  private primaryRows: number | null = null;
  private primaryCursorRow: number | null = null;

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
          const cursorRow = this.pending.cursorRow === undefined ? this.primaryCursorRow : this.pending.cursorRow;
          if (this.pending.invalid) {
            committed.invalid = true;
            committed.scroll = null;
          } else if (this.pending.scroll !== null) {
            mergeScroll(
              committed,
              exactScrollWithStationaryRegions(this.pending, this.pending.scroll),
            );
          } else if (this.pending.semanticGeometryBlocked) {
            committed.invalid = true;
            committed.scroll = null;
          } else if (this.pending.semanticScrollCount > 1) {
            committed.invalid = true;
            committed.scroll = null;
          } else if (this.pending.semanticScrollDelta !== null) {
            const scroll =
              this.pending.semanticGeometry === null
                ? inferPrimaryViewportScroll(
                    this.pending.damage,
                    this.primaryColumns,
                    this.primaryRows,
                    this.primaryCursorRow,
                    cursorRow,
                    this.pending.semanticScrollDelta,
                  )
                : scrollFromViewportGeometry(
                    this.pending.semanticGeometry,
                    this.primaryColumns,
                    this.primaryRows,
                    this.pending.semanticScrollDelta,
                  );
            if (scroll === null) {
              committed.invalid = true;
              committed.scroll = null;
            } else {
              mergeScroll(committed, scroll);
            }
          } else {
            committed.damage.push(...this.pending.damage);
          }
          if (committed.scroll !== null) {
            const cursorDecorationRegions = cursorDecorationDamageRegions(
              this.pending.damage,
              committed.scroll,
              [this.primaryCursorRow, cursorRow],
            );
            if (cursorDecorationRegions.length > 0) {
              committed.scroll = { ...committed.scroll, cursorDecorationRegions };
            }
          }
          this.primaryCursorRow = cursorRow;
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

        if (eventName === "win_viewport") {
          const scrollDelta = parameters[7];
          if (scrollDelta === undefined || scrollDelta === 0) {
            continue;
          }
          if (!isInteger(scrollDelta)) {
            this.pending.invalid = true;
            this.pending.scroll = null;
          } else {
            const wheelFallback = parameters[8] === WHEEL_VIEWPORT_GEOMETRY_MARKER;
            if (wheelFallback && (this.pending.semanticScrollCount > 0 || this.pending.semanticGeometryBlocked)) {
              continue;
            }
            if (!wheelFallback && this.pending.semanticWheelFallback) {
              this.pending.semanticScrollCount = 0;
              this.pending.semanticScrollDelta = null;
              this.pending.semanticGeometry = null;
              this.pending.semanticGeometryBlocked = false;
              this.pending.semanticWheelFallback = false;
            }
            const geometry = parseViewportGeometry(parameters);
            if (geometry === "invalid") {
              this.pending.invalid = true;
              this.pending.scroll = null;
              continue;
            }
            if (geometry === "blocked") {
              this.pending.semanticGeometryBlocked = true;
            }
            this.pending.semanticScrollCount += 1;
            this.pending.semanticScrollDelta ??= scrollDelta;
            this.pending.semanticWheelFallback = wheelFallback;
            if (geometry !== "blocked") {
              this.pending.semanticGeometry ??= geometry;
            }
          }
          continue;
        }

        if (eventName === "grid_resize" && parameters[0] === PRIMARY_GRID_ID) {
          const columns = parameters[1];
          const rows = parameters[2];
          if (isInteger(columns) && columns > 0 && isInteger(rows) && rows > 0) {
            this.primaryColumns = columns;
            this.primaryRows = rows;
          } else {
            this.primaryColumns = null;
            this.primaryRows = null;
          }
        }

        if (eventName === "grid_cursor_goto" && parameters[0] === PRIMARY_GRID_ID) {
          const row = parameters[1];
          this.pending.cursorRow = isInteger(row) && row >= 0 ? row : null;
        }

        if (
          (eventName === "grid_resize" || eventName === "grid_clear" || eventName === "grid_destroy") &&
          parameters[0] === PRIMARY_GRID_ID
        ) {
          this.pending.invalid = true;
          this.pending.scroll = null;
          if (eventName === "grid_destroy") {
            this.pending.cursorRow = null;
            this.primaryColumns = null;
            this.primaryRows = null;
            this.primaryCursorRow = null;
          }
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
    this.primaryColumns = null;
    this.primaryRows = null;
    this.primaryCursorRow = null;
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

/** Tiles authoritative incoming rows against the translated source snapshot. */
export function scrollIncomingDrawGeometry(
  scroll: GridScrollRegion,
  metrics: RendererMetrics,
  positionRows: number,
  targetRows: number,
): ScrollIncomingDrawGeometry {
  const geometry = scrollDrawGeometry(scroll, metrics, positionRows);
  const targetGeometry = scrollDrawGeometry(scroll, metrics, targetRows);
  const translationY = geometry.translationY - targetGeometry.translationY;
  const sourceY =
    targetGeometry.translationY < 0
      ? geometry.clipY + geometry.clipHeight + targetGeometry.translationY
      : geometry.clipY;
  return {
    sourceY,
    height: Math.abs(targetGeometry.translationY),
    destinationY: sourceY + translationY,
    translationY,
    targetTranslationY: targetGeometry.translationY,
  };
}

/** Refills a translated stationary-mask hole with correctly ordered destination rows. */
export function scrollStationaryShadowDrawGeometry(
  scroll: GridScrollRegion,
  stationaryRegion: GridDamageRegion,
  metrics: RendererMetrics,
  positionRows: number,
  targetRows: number,
): ScrollStationaryShadowDrawGeometry | null {
  const viewport = scrollDrawGeometry(scroll, metrics, positionRows);
  const stationary = scrollDrawGeometry(
    { ...stationaryRegion, rowDelta: scroll.rowDelta },
    metrics,
    0,
  );
  const incoming = scrollIncomingDrawGeometry(scroll, metrics, positionRows, targetRows);
  const translationY = viewport.translationY;
  if (translationY === 0) {
    return null;
  }

  const shadowTop = stationary.clipY + translationY;
  const shadowBottom = shadowTop + stationary.clipHeight;
  const viewportBottom = viewport.clipY + viewport.clipHeight;
  const destinationY = Math.max(shadowTop, viewport.clipY, viewport.clipY + incoming.translationY);
  const destinationBottom = Math.min(
    shadowBottom,
    viewportBottom,
    viewportBottom + incoming.translationY,
  );
  if (destinationBottom <= destinationY) {
    return null;
  }
  return {
    sourceX: stationary.clipX,
    sourceY: destinationY - incoming.translationY,
    width: stationary.clipWidth,
    height: destinationBottom - destinationY,
    destinationX: stationary.clipX,
    destinationY,
  };
}

function validForMetrics(scroll: GridScrollRegion, metrics: RendererMetrics): boolean {
  const stationaryRegions = scroll.stationaryRegions ?? [];
  return (
    scroll.grid === PRIMARY_GRID_ID &&
    scroll.top >= 0 &&
    scroll.left >= 0 &&
    scroll.bottom <= metrics.rows &&
    scroll.right <= metrics.columns &&
    scroll.bottom > scroll.top &&
    scroll.right > scroll.left &&
    Math.abs(scroll.rowDelta) < scroll.bottom - scroll.top &&
    stationaryRegions.every(
      (region) =>
        region.grid === scroll.grid &&
        region.top >= scroll.top &&
        region.bottom <= scroll.bottom &&
        region.left >= scroll.left &&
        region.right <= scroll.right &&
        region.bottom > region.top &&
        region.right > region.left,
    )
  );
}

function maskedTravelAvailable(
  scroll: GridScrollRegion,
  targetRows: number,
  maskRegions: readonly GridDamageRegion[],
): boolean {
  return maskRegions.every((region) => {
    if (region.grid !== scroll.grid) {
      return true;
    }
    if (targetRows > 0) {
      return region.bottom >= scroll.bottom || region.bottom + targetRows <= scroll.bottom;
    }
    if (targetRows < 0) {
      return region.top <= scroll.top || region.top + targetRows >= scroll.top;
    }
    return true;
  });
}

export class CanvasScrollAnimator {
  private readonly context: CanvasRenderingContext2D;
  private readonly driver: AnimationDriver;
  private pending: PendingAnimation | null = null;
  private active: ActiveAnimation | null = null;
  private frameHandle: number | null = null;
  private reducedMotion = false;
  private hasRenderedFrame = false;
  private refreshDestinationOnCommit = false;
  private viewportOffsetRows = 0;
  private metrics: RendererMetrics | null = null;

  public cursorViewportOffsetRows(cursor: GridCursor | null): number {
    return this.active !== null && cursorInScrollRegion(cursor, this.active.scroll)
      ? this.viewportOffsetRows
      : 0;
  }

  public get pendingCursorDecorationRegions(): readonly GridDamageRegion[] {
    return this.pending?.scroll.cursorDecorationRegions ?? [];
  }

  public constructor(
    private readonly baseCanvas: HTMLCanvasElement,
    private readonly overlayCanvas: HTMLCanvasElement,
    private readonly onViewportOffsetChange: (
      rows: number,
      metrics: RendererMetrics,
      scroll: GridScrollRegion | null,
    ) => void = () => undefined,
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
    this.overlayCanvas.dataset.scrollVelocity = "0";
    this.overlayCanvas.dataset.scrollTranslationY = "0";
    this.overlayCanvas.dataset.scrollIncomingTranslationY = "0";
    this.overlayCanvas.dataset.scrollTargetTranslationY = "0";
    this.overlayCanvas.dataset.scrollAnimationCount = "0";
    this.overlayCanvas.dataset.scrollFrameCount = "0";
    this.overlayCanvas.dataset.lastScrollFrameCount = "0";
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

  /** Refreshes destination pixels when an ordinary redraw overlaps an active transition. */
  public invalidate(damage: readonly GridDamageRegion[]): void {
    const active = this.active;
    if (
      active !== null &&
      damage.some(
        (region) =>
          region.grid === active.scroll.grid &&
          region.top < active.scroll.bottom &&
          region.bottom > active.scroll.top &&
          region.left < active.scroll.right &&
          region.right > active.scroll.left,
      )
    ) {
      this.refreshDestinationOnCommit = true;
    }
  }

  /** Captures the current visual before the authoritative grid is mutated. */
  public prepare(
    scroll: GridScrollRegion,
    metrics: RendererMetrics,
    sourceOverride?: HTMLCanvasElement,
  ): boolean {
    this.metrics = metrics;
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
      const combinedScroll = withMergedCursorDecorationRegions(
        { ...scroll, rowDelta },
        this.pending.scroll,
      );
      const maskRegions = normalizedStationaryRegions([
        ...this.pending.maskRegions,
        ...(scroll.stationaryRegions ?? []),
      ]);
      if (rowDelta === 0) {
        this.cancel();
        return false;
      }
      if (
        Math.abs(rowDelta) >= scroll.bottom - scroll.top ||
        Math.abs(target) >= scroll.bottom - scroll.top ||
        !maskedTravelAvailable(scroll, target, maskRegions)
      ) {
        this.pending = {
          maskRegions,
          position: 0,
          scroll: withMergedCursorDecorationRegions(scroll, this.pending.scroll),
          source: this.maskStationaryRegions(
            sourceOverride ?? this.captureBase(),
            { ...scroll, stationaryRegions: maskRegions },
            metrics,
          ),
          target: -scroll.rowDelta,
          velocity: this.pending.velocity,
        };
        this.overlayCanvas.dataset.scrollState = "pending";
        return true;
      }
      this.pending = {
        ...this.pending,
        scroll: combinedScroll,
        maskRegions,
        target,
      };
      this.maskStationaryRegions(
        this.pending.source,
        { ...scroll, stationaryRegions: this.pending.maskRegions },
        metrics,
      );
      this.overlayCanvas.dataset.scrollState = "pending";
      return true;
    }

    const active = this.active;
    let source: HTMLCanvasElement;
    let target = -scroll.rowDelta;
    let velocity = 0;
    let position = 0;
    let maskRegions = normalizedStationaryRegions(scroll.stationaryRegions ?? []);
    if (active !== null && sameRegion(active.scroll, scroll)) {
      scroll = withMergedCursorDecorationRegions(scroll, active.scroll);
      maskRegions = normalizedStationaryRegions([
        ...active.maskRegions,
        ...(scroll.stationaryRegions ?? []),
      ]);
      target += active.target;
      velocity = active.velocity;
      if (
        Math.abs(target) >= scroll.bottom - scroll.top ||
        !maskedTravelAvailable(scroll, target, maskRegions)
      ) {
        source = this.maskStationaryRegions(
          sourceOverride ?? this.captureBase(),
          { ...scroll, stationaryRegions: maskRegions },
          metrics,
        );
        position = 0;
        target = -scroll.rowDelta;
      } else {
        source = this.maskStationaryRegions(
          active.source,
          { ...scroll, stationaryRegions: maskRegions },
          metrics,
        );
        position = active.position;
      }
      this.stopActive(false);
    } else {
      if (active !== null) {
        this.stopActive(true);
      }
      source =
        sourceOverride === undefined
          ? this.captureComposite(scroll, metrics)
          : this.maskStationaryRegions(sourceOverride, scroll, metrics);
    }
    if (Math.abs(target) >= scroll.bottom - scroll.top) {
      this.cancel();
      return false;
    }
    this.pending = { maskRegions, position, source, scroll, target, velocity };
    this.overlayCanvas.dataset.scrollState = "pending";
    return true;
  }

  /** Starts a prepared transition after the final grid has been painted. */
  public commit(metrics: RendererMetrics, destinationOverride?: HTMLCanvasElement): void {
    this.metrics = metrics;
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
      if (this.active !== null && this.refreshDestinationOnCommit) {
        this.active.stationaryFill = this.captureBase();
        this.active.destination = this.maskStationaryRegions(
          this.copyCanvas(this.active.stationaryFill),
          this.active.scroll,
          metrics,
        );
        this.refreshDestinationOnCommit = false;
        this.drawActive(metrics);
      }
      return;
    }
    if (!canAnimate) {
      this.stopActive(true);
      return;
    }

    const animationCount = Number(this.overlayCanvas.dataset.scrollAnimationCount ?? "0") + 1;
    this.refreshDestinationOnCommit = false;
    const stationaryFill = destinationOverride ?? this.captureBase();
    this.active = {
      ...pending,
      destination: this.maskStationaryRegions(
        this.copyCanvas(stationaryFill),
        pending.scroll,
        metrics,
      ),
      stationaryFill,
      position: pending.position,
      velocity: pending.velocity,
      lastTimestamp: this.driver.now(),
      frameCount: 0,
    };
    this.viewportOffsetRows = pending.position - pending.target;
    this.overlayCanvas.hidden = false;
    this.overlayCanvas.dataset.scrollAnimationCount = String(animationCount);
    this.overlayCanvas.dataset.scrollFrameCount = "0";
    this.overlayCanvas.dataset.lastScrollRowDelta = String(pending.scroll.rowDelta);
    this.overlayCanvas.dataset.scrollVelocity = pending.velocity.toFixed(4);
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

  private captureComposite(scroll: GridScrollRegion, metrics: RendererMetrics): HTMLCanvasElement {
    const source = this.captureBase();
    const context = source.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D scroll capture is unavailable");
    }
    if (!this.overlayCanvas.hidden) {
      context.drawImage(this.overlayCanvas, 0, 0);
    }
    return this.maskStationaryRegions(
      source,
      scroll,
      metrics,
    );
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

  private copyCanvas(canvas: HTMLCanvasElement): HTMLCanvasElement {
    const copy = this.overlayCanvas.ownerDocument.createElement("canvas");
    copy.width = canvas.width;
    copy.height = canvas.height;
    const context = copy.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D scroll capture is unavailable");
    }
    context.drawImage(canvas, 0, 0);
    return copy;
  }

  /** Removes composited float pixels before a captured grid is translated. */
  private maskStationaryRegions(
    canvas: HTMLCanvasElement,
    scroll: GridScrollRegion,
    metrics: RendererMetrics,
  ): HTMLCanvasElement {
    const context = canvas.getContext("2d");
    if (context === null) {
      throw new Error("Canvas 2D scroll masking is unavailable");
    }
    context.save();
    context.setTransform(1, 0, 0, 1, 0, 0);
    for (const stationaryRegion of scroll.stationaryRegions ?? []) {
      const geometry = scrollDrawGeometry(
        { ...stationaryRegion, rowDelta: scroll.rowDelta },
        metrics,
        0,
      );
      context.clearRect(geometry.clipX, geometry.clipY, geometry.clipWidth, geometry.clipHeight);
    }
    context.restore();
    return canvas;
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
    this.overlayCanvas.dataset.scrollVelocity = active.velocity.toFixed(4);
    active.frameCount += 1;
    this.drawActive(metrics, true);

    if (
      Math.abs(active.position - active.target) <= SETTLE_POSITION_EPSILON &&
      Math.abs(active.velocity) <= SETTLE_VELOCITY_EPSILON
    ) {
      active.position = active.target;
      active.velocity = 0;
      this.drawActive(metrics, true);
      this.stopActive(true);
      return;
    }
    this.frameHandle = this.driver.requestFrame((nextTimestamp) => this.step(nextTimestamp, metrics));
  }

  private drawActive(metrics: RendererMetrics, notifyViewport = false): void {
    const active = this.active;
    if (active === null) {
      return;
    }
    const geometry = scrollDrawGeometry(active.scroll, metrics, active.position);
    const incoming = scrollIncomingDrawGeometry(
      active.scroll,
      metrics,
      active.position,
      active.target,
    );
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
    if (incoming.height > 0) {
      context.drawImage(
        active.destination,
        geometry.clipX,
        incoming.sourceY,
        geometry.clipWidth,
        incoming.height,
        geometry.clipX,
        incoming.destinationY,
        geometry.clipWidth,
        incoming.height,
      );
    }
    for (const stationaryRegion of active.maskRegions) {
      const shadow = scrollStationaryShadowDrawGeometry(
        active.scroll,
        stationaryRegion,
        metrics,
        active.position,
        active.target,
      );
      if (shadow !== null) {
        context.drawImage(
          active.stationaryFill,
          shadow.sourceX,
          shadow.sourceY,
          shadow.width,
          shadow.height,
          shadow.destinationX,
          shadow.destinationY,
          shadow.width,
          shadow.height,
        );
      }
    }
    for (const stationaryRegion of active.scroll.stationaryRegions ?? []) {
      const stationaryGeometry = scrollDrawGeometry(
        { ...stationaryRegion, rowDelta: active.scroll.rowDelta },
        metrics,
        0,
      );
      context.clearRect(
        stationaryGeometry.clipX,
        stationaryGeometry.clipY,
        stationaryGeometry.clipWidth,
        stationaryGeometry.clipHeight,
      );
    }
    context.restore();
    this.viewportOffsetRows = active.position - active.target;
    if (notifyViewport) {
      this.onViewportOffsetChange(this.viewportOffsetRows, metrics, active.scroll);
    }
    this.overlayCanvas.dataset.scrollOffset = active.position.toFixed(4);
    this.overlayCanvas.dataset.scrollTranslationY = String(geometry.translationY);
    this.overlayCanvas.dataset.scrollIncomingTranslationY = String(incoming.translationY);
    this.overlayCanvas.dataset.scrollTargetTranslationY = String(incoming.targetTranslationY);
    this.overlayCanvas.dataset.scrollFrameCount = String(active.frameCount);
  }

  private stopActive(resetVelocity: boolean): void {
    const stoppedScroll = this.active?.scroll ?? null;
    if (this.frameHandle !== null) {
      this.driver.cancelFrame(this.frameHandle);
      this.frameHandle = null;
    }
    if (this.active !== null) {
      this.overlayCanvas.dataset.lastScrollFrameCount = String(this.active.frameCount);
    }
    this.active = null;
    this.refreshDestinationOnCommit = false;
    this.context.save();
    this.context.setTransform(1, 0, 0, 1, 0, 0);
    this.context.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
    this.context.restore();
    this.overlayCanvas.hidden = true;
    this.overlayCanvas.dataset.scrollState = "idle";
    this.overlayCanvas.dataset.scrollOffset = "0";
    this.overlayCanvas.dataset.scrollVelocity = "0";
    this.overlayCanvas.dataset.scrollTranslationY = "0";
    this.overlayCanvas.dataset.scrollIncomingTranslationY = "0";
    this.overlayCanvas.dataset.scrollTargetTranslationY = "0";
    this.overlayCanvas.dataset.scrollFrameCount = "0";
    if (resetVelocity) {
      this.pending = null;
      if (this.viewportOffsetRows !== 0) {
        this.viewportOffsetRows = 0;
        if (this.metrics !== null) {
          this.onViewportOffsetChange(0, this.metrics, stoppedScroll);
        }
      }
    }
  }
}
