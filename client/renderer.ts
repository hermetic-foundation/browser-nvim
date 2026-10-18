import { MAX_GRID_COLUMNS, MAX_GRID_ROWS, MIN_GRID_COLUMNS, MIN_GRID_ROWS } from "../shared/protocol";
import type { GridCell, GridRowSnapshot, NvimUiSnapshot, ResolvedHighlight } from "./grid";
import { NvimGridState, PRIMARY_GRID_ID } from "./grid";
import { resolveGridLayouts, screenGridPoint, type ResolvedGridLayout } from "./layout";
import type { AnimatedLineView } from "./line_history";

const FONT_SIZE = 14;
const LINE_HEIGHT = 20;
const FONT_FAMILY = 'ui-monospace, "Cascadia Code", "SFMono-Regular", Consolas, monospace';
const FALLBACK_FOREGROUND = 0xd6dee3;
const FALLBACK_BACKGROUND = 0x11161a;

export interface GridDimensions {
  readonly columns: number;
  readonly rows: number;
}

export interface GridPoint {
  readonly column: number;
  readonly row: number;
}

export interface GridRenderRegion {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

export interface RedrawRenderDamage {
  readonly forceFullRender: boolean;
  readonly regions: readonly GridRenderRegion[];
}

export interface RendererMetrics extends GridDimensions {
  readonly cellWidth: number;
  readonly lineHeight: number;
  readonly pixelRatio: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

export interface RendererFrameStats {
  readonly animatedBackgroundCells: number;
  readonly animatedCacheBuilds: number;
  readonly animatedCacheHits: number;
  readonly animatedContentCells: number;
  readonly animatedGrids: number;
  readonly authoritativeBackgroundCells: number;
  readonly authoritativeContentCells: number;
  readonly backgroundFills: number;
  readonly decorations: number;
  readonly drawStyleCacheHits: number;
  readonly fullRender: boolean;
  readonly glyphs: number;
  readonly grids: number;
  readonly highlightLookups: number;
}

type MutableRendererFrameStats = { -readonly [Key in keyof RendererFrameStats]: RendererFrameStats[Key] };

function emptyRendererFrameStats(fullRender = false): MutableRendererFrameStats {
  return {
    animatedBackgroundCells: 0,
    animatedCacheBuilds: 0,
    animatedCacheHits: 0,
    animatedContentCells: 0,
    animatedGrids: 0,
    authoritativeBackgroundCells: 0,
    authoritativeContentCells: 0,
    backgroundFills: 0,
    decorations: 0,
    drawStyleCacheHits: 0,
    fullRender,
    glyphs: 0,
    grids: 0,
    highlightLookups: 0,
  };
}

export function colorToCss(color: number | null | undefined, fallback: number): string {
  const resolved = typeof color === "number" && color >= 0 && color <= 0xff_ffff ? color : fallback;
  return `#${resolved.toString(16).padStart(6, "0")}`;
}

export function blendRgb(foreground: number, background: number, transparency: number): number {
  const ratio = Math.max(0, Math.min(100, transparency)) / 100;
  const channel = (shift: number): number => {
    const foregroundChannel = (foreground >> shift) & 0xff;
    const backgroundChannel = (background >> shift) & 0xff;
    return Math.round(foregroundChannel * (1 - ratio) + backgroundChannel * ratio);
  };
  return (channel(16) << 16) | (channel(8) << 8) | channel(0);
}

export function clampGridDimensions(columns: number, rows: number): GridDimensions {
  return {
    columns: Math.max(MIN_GRID_COLUMNS, Math.min(MAX_GRID_COLUMNS, Math.floor(columns))),
    rows: Math.max(MIN_GRID_ROWS, Math.min(MAX_GRID_ROWS, Math.floor(rows))),
  };
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function primaryGridLineDamage(parameters: readonly unknown[]): GridRenderRegion | "invalid" | null {
  if (parameters[0] !== PRIMARY_GRID_ID) {
    return null;
  }
  const row = parameters[1];
  const column = parameters[2];
  const cells = parameters[3];
  if (!integer(row) || row < 0 || !integer(column) || column < 0 || !Array.isArray(cells)) {
    return "invalid";
  }

  let width = 0;
  for (const rawCell of cells) {
    if (!Array.isArray(rawCell) || typeof rawCell[0] !== "string") {
      return "invalid";
    }
    const repeat = integer(rawCell[2]) && rawCell[2] > 0 ? rawCell[2] : 1;
    width += repeat;
  }
  return width === 0 ? null : { top: row, bottom: row + 1, left: column, right: column + width };
}

function primaryGridScrollDamage(parameters: readonly unknown[]): GridRenderRegion | "invalid" | null {
  if (parameters[0] !== PRIMARY_GRID_ID) {
    return null;
  }
  const [top, bottom, left, right, rowDelta, columnDelta] = parameters.slice(1, 7);
  if (
    !integer(top) ||
    !integer(bottom) ||
    !integer(left) ||
    !integer(right) ||
    !integer(rowDelta) ||
    !integer(columnDelta) ||
    top < 0 ||
    left < 0 ||
    bottom <= top ||
    right <= left
  ) {
    return "invalid";
  }
  return rowDelta === 0 && columnDelta === 0 ? null : { top, bottom, left, right };
}

/** Returns every primary-grid pixel mutation in a flushed redraw batch. */
export function redrawRenderDamage(events: readonly unknown[]): RedrawRenderDamage {
  const regions: GridRenderRegion[] = [];
  let forceFullRender = false;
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
      if (eventName === "default_colors_set" || eventName === "hl_attr_define") {
        forceFullRender = true;
        continue;
      }
      if (
        (eventName === "grid_resize" || eventName === "grid_clear" || eventName === "grid_destroy") &&
        parameters[0] === PRIMARY_GRID_ID
      ) {
        forceFullRender = true;
        continue;
      }
      const damage =
        eventName === "grid_line"
          ? primaryGridLineDamage(parameters)
          : eventName === "grid_scroll"
            ? primaryGridScrollDamage(parameters)
            : null;
      if (damage === "invalid") {
        forceFullRender = true;
      } else if (damage !== null) {
        regions.push(damage);
      }
    }
  }
  return { forceFullRender, regions };
}

function normalizedDirtyRegions(
  regions: readonly GridRenderRegion[],
  width: number,
  height: number,
): GridRenderRegion[] {
  const spansByRow = new Map<number, Array<{ left: number; right: number }>>();
  for (const region of regions) {
    if (![region.top, region.bottom, region.left, region.right].every(Number.isFinite)) {
      continue;
    }
    const top = Math.max(0, Math.min(height, Math.floor(region.top)));
    const bottom = Math.max(0, Math.min(height, Math.ceil(region.bottom)));
    const left = Math.max(0, Math.min(width, Math.floor(region.left) - 1));
    const right = Math.max(0, Math.min(width, Math.ceil(region.right) + 1));
    if (bottom <= top || right <= left) {
      continue;
    }
    for (let row = top; row < bottom; row += 1) {
      const spans = spansByRow.get(row) ?? [];
      spans.push({ left, right });
      spansByRow.set(row, spans);
    }
  }

  const normalized: GridRenderRegion[] = [];
  for (const [row, spans] of [...spansByRow.entries()].sort(([left], [right]) => left - right)) {
    spans.sort((left, right) => left.left - right.left || left.right - right.right);
    let merged: { left: number; right: number } | null = null;
    for (const span of spans) {
      if (merged === null) {
        merged = { ...span };
      } else if (span.left <= merged.right) {
        merged.right = Math.max(merged.right, span.right);
      } else {
        normalized.push({ top: row, bottom: row + 1, ...merged });
        merged = { ...span };
      }
    }
    if (merged !== null) {
      normalized.push({ top: row, bottom: row + 1, ...merged });
    }
  }
  return normalized;
}

function stationaryGridRegions(layout: ResolvedGridLayout): GridRenderRegion[] {
  const top = layout.margins.top;
  const bottom = layout.height - layout.margins.bottom;
  const left = layout.margins.left;
  const right = layout.width - layout.margins.right;
  const regions: GridRenderRegion[] = [];
  if (top > 0) {
    regions.push({ top: 0, bottom: top, left: 0, right: layout.width });
  }
  if (bottom < layout.height) {
    regions.push({ top: bottom, bottom: layout.height, left: 0, right: layout.width });
  }
  if (bottom > top && left > 0) {
    regions.push({ top, bottom, left: 0, right: left });
  }
  if (bottom > top && right < layout.width) {
    regions.push({ top, bottom, left: right, right: layout.width });
  }
  return regions;
}

function subtractRegion(
  region: GridRenderRegion,
  occluder: GridRenderRegion,
): GridRenderRegion[] {
  const top = Math.max(region.top, occluder.top);
  const bottom = Math.min(region.bottom, occluder.bottom);
  const left = Math.max(region.left, occluder.left);
  const right = Math.min(region.right, occluder.right);
  if (bottom <= top || right <= left) {
    return [region];
  }
  const visible: GridRenderRegion[] = [];
  if (region.top < top) {
    visible.push({ ...region, bottom: top });
  }
  if (bottom < region.bottom) {
    visible.push({ ...region, top: bottom });
  }
  if (region.left < left) {
    visible.push({ top, bottom, left: region.left, right: left });
  }
  if (right < region.right) {
    visible.push({ top, bottom, left: right, right: region.right });
  }
  return visible;
}

function visibleGridRegions(
  layout: ResolvedGridLayout,
  layoutIndex: number,
  layouts: readonly ResolvedGridLayout[],
  regions: readonly GridRenderRegion[],
): GridRenderRegion[] {
  let visible = [...regions];
  for (let index = layoutIndex + 1; index < layouts.length && visible.length > 0; index += 1) {
    const occludingLayout = layouts[index];
    if (occludingLayout === undefined) {
      continue;
    }
    // Only omit cells wholly covered by a later grid. Fractional float edges
    // retain their underlying pixels so compositing cannot expose a seam.
    const occluder = {
      top: Math.ceil(occludingLayout.row - layout.row),
      bottom: Math.floor(occludingLayout.row + occludingLayout.height - layout.row),
      left: Math.ceil(occludingLayout.column - layout.column),
      right: Math.floor(occludingLayout.column + occludingLayout.width - layout.column),
    };
    visible = visible.flatMap((region) => subtractRegion(region, occluder));
  }
  return visible;
}

interface AnimatedRowAtlas {
  readonly canvas: HTMLCanvasElement;
  readonly context: CanvasRenderingContext2D;
  readonly paletteRevision: number;
  readonly left: number;
  readonly right: number;
  readonly capacity: number;
  readonly slots: Array<GridRowSnapshot | null>;
  readonly rowSlots: Map<GridRowSnapshot, number>;
}

interface CellDrawStyle {
  readonly highlight: ResolvedHighlight;
  readonly foreground: number;
  readonly foregroundCss: string;
  readonly background: number;
  readonly backgroundCss: string;
  readonly decorationCss: string;
  readonly font: string;
  readonly decorated: boolean;
}

export class CanvasGridRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private readonly cursorCanvas: HTMLCanvasElement | null;
  private readonly cursorContext: CanvasRenderingContext2D | null;
  private cellWidth: number;
  private viewportWidth = 1;
  private viewportHeight = 1;
  private pixelRatio = 1;
  private lineHeight = LINE_HEIGHT;
  private columns = MIN_GRID_COLUMNS;
  private rows = MIN_GRID_ROWS;
  private focused = true;
  private hasRenderedGrid = false;
  private renderedGridWidth: number | null = null;
  private renderedGridHeight: number | null = null;
  private renderedDefaultForeground: number | null = null;
  private renderedDefaultBackground: number | null = null;
  private profiling = false;
  private activeFrameStats: MutableRendererFrameStats | null = null;
  private latestFrameStats: RendererFrameStats = emptyRendererFrameStats();
  private readonly animatedRowAtlases = new Map<number, AnimatedRowAtlas>();
  private readonly cellDrawStyles = new Map<number, CellDrawStyle>();
  private drawStyleState: NvimGridState | null = null;
  private drawStylePaletteRevision = -1;
  private drawStyleForeground = FALLBACK_FOREGROUND;
  private drawStyleBackground = FALLBACK_BACKGROUND;

  public constructor(canvas: HTMLCanvasElement, cursorCanvas: HTMLCanvasElement | null = null) {
    const context = canvas.getContext("2d", { alpha: false });
    if (context === null) {
      throw new Error("Canvas 2D rendering is unavailable");
    }
    const cursorContext = cursorCanvas?.getContext("2d") ?? null;
    if (cursorCanvas !== null && cursorContext === null) {
      throw new Error("Canvas 2D cursor rendering is unavailable");
    }
    this.canvas = canvas;
    this.context = context;
    this.cursorCanvas = cursorCanvas;
    this.cursorContext = cursorContext;
    context.font = `${FONT_SIZE}px ${FONT_FAMILY}`;
    this.cellWidth = Math.max(1, context.measureText("M").width);
  }

  public get metrics(): RendererMetrics {
    return {
      columns: this.columns,
      rows: this.rows,
      cellWidth: this.cellWidth,
      lineHeight: this.lineHeight,
      pixelRatio: this.pixelRatio,
      viewportWidth: this.viewportWidth,
      viewportHeight: this.viewportHeight,
    };
  }

  public get frameStats(): RendererFrameStats {
    return this.latestFrameStats;
  }

  public setProfiling(enabled: boolean): void {
    this.profiling = enabled;
  }

  public updateViewport(width: number, height: number, pixelRatio = window.devicePixelRatio || 1): GridDimensions {
    const viewportWidth = Math.max(1, width);
    const viewportHeight = Math.max(1, height);
    const resolvedPixelRatio = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1;

    this.context.font = `${FONT_SIZE}px ${FONT_FAMILY}`;
    // Grid boundaries must land on device pixels, including fractional zoom
    // and display scaling. Otherwise atlas copies resample text a second time.
    const cellWidth = Math.max(1, Math.round(this.context.measureText("M").width * resolvedPixelRatio)) / resolvedPixelRatio;
    this.lineHeight = Math.max(1, Math.round(LINE_HEIGHT * resolvedPixelRatio)) / resolvedPixelRatio;
    if (
      viewportWidth !== this.viewportWidth ||
      viewportHeight !== this.viewportHeight ||
      resolvedPixelRatio !== this.pixelRatio ||
      cellWidth !== this.cellWidth
    ) {
      this.hasRenderedGrid = false;
      this.animatedRowAtlases.clear();
    }
    this.viewportWidth = viewportWidth;
    this.viewportHeight = viewportHeight;
    this.pixelRatio = resolvedPixelRatio;
    this.cellWidth = cellWidth;
    const dimensions = clampGridDimensions(viewportWidth / cellWidth, viewportHeight / this.lineHeight);
    this.columns = dimensions.columns;
    this.rows = dimensions.rows;

    // ceil can turn a floating-point 1280.00001 into 1281, stretching every glyph.
    const backingWidth = Math.max(1, Math.round(this.viewportWidth * this.pixelRatio));
    const backingHeight = Math.max(1, Math.round(this.viewportHeight * this.pixelRatio));
    if (this.canvas.width !== backingWidth || this.canvas.height !== backingHeight) {
      this.canvas.width = backingWidth;
      this.canvas.height = backingHeight;
      this.hasRenderedGrid = false;
      this.animatedRowAtlases.clear();
    }
    if (
      this.cursorCanvas !== null &&
      (this.cursorCanvas.width !== backingWidth || this.cursorCanvas.height !== backingHeight)
    ) {
      this.cursorCanvas.width = backingWidth;
      this.cursorCanvas.height = backingHeight;
    }
    this.context.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
    this.context.textBaseline = "top";
    if (this.cursorContext !== null) {
      this.cursorContext.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
      this.cursorContext.textBaseline = "top";
    }
    return dimensions;
  }

  public setFocused(focused: boolean): void {
    this.focused = focused;
  }

  public pointFromClient(clientX: number, clientY: number): GridPoint {
    const bounds = this.canvas.getBoundingClientRect();
    const column = Math.floor((clientX - bounds.left) / this.cellWidth);
    const row = Math.floor((clientY - bounds.top) / this.lineHeight);
    return {
      column: Math.max(0, Math.min(this.columns - 1, column)),
      row: Math.max(0, Math.min(this.rows - 1, row)),
    };
  }

  /** Repaints the whole grid by default, or only the supplied primary-grid regions after an initial frame. */
  public render(
    state: NvimGridState,
    dirtyRegions: readonly GridRenderRegion[] | null = null,
    animatedViews: ReadonlyMap<number, AnimatedLineView> = new Map(),
  ): NvimUiSnapshot {
    const snapshot = state.snapshot();
    const defaultForeground = snapshot.defaultColors?.foreground ?? FALLBACK_FOREGROUND;
    const defaultBackground = snapshot.defaultColors?.background ?? FALLBACK_BACKGROUND;
    this.prepareDrawStyles(state, defaultForeground, defaultBackground);
    const context = this.context;
    const grid = snapshot.primaryGrid;
    const layouts = resolveGridLayouts(snapshot);
    const multigrid = snapshot.placements.size > 0;
    const fullRender =
      multigrid ||
      dirtyRegions === null ||
      !this.hasRenderedGrid ||
      this.renderedGridWidth !== (grid?.width ?? null) ||
      this.renderedGridHeight !== (grid?.height ?? null) ||
      this.renderedDefaultForeground !== defaultForeground ||
      this.renderedDefaultBackground !== defaultBackground;
    this.activeFrameStats = this.profiling ? emptyRendererFrameStats(fullRender) : null;

    context.save();
    context.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
    if (fullRender) {
      context.fillStyle = colorToCss(defaultBackground, FALLBACK_BACKGROUND);
      context.fillRect(0, 0, this.viewportWidth, this.viewportHeight);
    }

    if (multigrid) {
      for (let layoutIndex = 0; layoutIndex < layouts.length; layoutIndex += 1) {
        const layout = layouts[layoutIndex];
        if (layout === undefined) {
          continue;
        }
        const placedGrid = snapshot.grids.get(layout.grid);
        if (placedGrid === undefined) {
          continue;
        }
        if (this.activeFrameStats !== null) {
          this.activeFrameStats.grids += 1;
        }
        const fullRegion = { top: 0, bottom: placedGrid.height, left: 0, right: placedGrid.width };
        const animatedView = animatedViews.get(layout.grid);
        const baseRegions = animatedView === undefined ? [fullRegion] : stationaryGridRegions(layout);
        const regions = visibleGridRegions(layout, layoutIndex, layouts, baseRegions);
        context.save();
        context.translate(layout.column * this.cellWidth, layout.row * this.lineHeight);
        for (const region of regions) {
          this.drawGridRegionBackgrounds(context, state, placedGrid.rows, region);
        }
        for (const region of regions) {
          this.drawGridRegionContents(context, state, placedGrid.rows, region);
        }
        if (animatedView !== undefined) {
          if (this.activeFrameStats !== null) {
            this.activeFrameStats.animatedGrids += 1;
          }
          this.drawAnimatedGridRows(
            context,
            state,
            layout,
            animatedView,
            defaultBackground,
          );
        }
        context.restore();
      }
      if (this.cursorContext === null) {
        this.drawCursor(context, state, snapshot, layouts, defaultForeground);
      }
    } else if (grid !== null) {
      if (this.activeFrameStats !== null) {
        this.activeFrameStats.grids += 1;
      }
      this.columns = grid.width;
      this.rows = grid.height;
      context.beginPath();
      context.rect(0, 0, Math.min(this.viewportWidth, grid.width * this.cellWidth), Math.min(this.viewportHeight, grid.height * this.lineHeight));
      context.clip();
      const regions = fullRender
        ? [{ top: 0, bottom: grid.height, left: 0, right: grid.width }]
        : normalizedDirtyRegions(dirtyRegions, grid.width, grid.height);
      for (const region of regions) {
        this.drawGridRegionBackgrounds(context, state, grid.rows, region);
      }
      for (const region of regions) {
        this.drawGridRegionContents(context, state, grid.rows, region);
      }
      if (this.cursorContext === null) {
        this.drawCursor(context, state, snapshot, layouts, defaultForeground);
      }
    }
    context.restore();
    this.hasRenderedGrid = true;
    this.renderedGridWidth = grid?.width ?? null;
    this.renderedGridHeight = grid?.height ?? null;
    this.renderedDefaultForeground = defaultForeground;
    this.renderedDefaultBackground = defaultBackground;
    const cursorPoint =
      snapshot.cursor === null
        ? null
        : screenGridPoint(
            layouts,
            snapshot.cursor.grid,
            snapshot.cursor.row,
            snapshot.cursor.column,
          );
    this.canvas.dataset.cursorRow = String(cursorPoint?.row ?? -1);
    this.canvas.dataset.physicalLineHeight = String(this.lineHeight * this.pixelRatio);
    this.renderCursorLayer(state, snapshot, layouts, defaultForeground);
    if (this.activeFrameStats !== null) {
      this.latestFrameStats = { ...this.activeFrameStats };
      this.activeFrameStats = null;
    }
    return snapshot;
  }

  private clipGridRegion(context: CanvasRenderingContext2D, region: GridRenderRegion): void {
    context.beginPath();
    context.rect(
      region.left * this.cellWidth,
      region.top * this.lineHeight,
      (region.right - region.left) * this.cellWidth,
      (region.bottom - region.top) * this.lineHeight,
    );
    context.clip();
  }

  private drawGridRegionBackgrounds(
    context: CanvasRenderingContext2D,
    state: NvimGridState,
    rows: readonly GridRowSnapshot[],
    region: GridRenderRegion,
  ): void {
    context.save();
    this.clipGridRegion(context, region);
    for (let rowIndex = region.top; rowIndex < region.bottom; rowIndex += 1) {
      const row = rows[rowIndex];
      if (row === undefined) {
        continue;
      }
      this.drawRowBackgrounds(
        context,
        state,
        row,
        rowIndex,
        region.left,
        region.right,
        "authoritative",
      );
    }
    context.restore();
  }

  private drawGridRegionContents(
    context: CanvasRenderingContext2D,
    state: NvimGridState,
    rows: readonly GridRowSnapshot[],
    region: GridRenderRegion,
  ): void {
    context.save();
    this.clipGridRegion(context, region);
    for (let rowIndex = region.top; rowIndex < region.bottom; rowIndex += 1) {
      const row = rows[rowIndex];
      if (row === undefined) {
        continue;
      }
      for (let column = region.left; column < region.right; column += 1) {
        const cell = row.cells[column];
        if (cell !== undefined) {
          if (this.activeFrameStats !== null) {
            this.activeFrameStats.authoritativeContentCells += 1;
          }
          this.drawCellContent(context, state, cell, rowIndex, column);
        }
      }
    }
    context.restore();
  }

  private drawAnimatedGridRows(
    context: CanvasRenderingContext2D,
    state: NvimGridState,
    layout: ResolvedGridLayout,
    view: AnimatedLineView,
    defaultBackground: number,
  ): void {
    const left = layout.margins.left;
    const right = layout.width - layout.margins.right;
    const top = layout.margins.top;
    const bottom = layout.height - layout.margins.bottom;
    if (right <= left || bottom <= top) {
      return;
    }
    const fractionalRows = Math.floor(view.position) - view.position;
    const fractionalPixels =
      Math.round(fractionalRows * this.lineHeight * this.pixelRatio) / this.pixelRatio;

    context.save();
    context.beginPath();
    context.rect(
      left * this.cellWidth,
      top * this.lineHeight,
      (right - left) * this.cellWidth,
      (bottom - top) * this.lineHeight,
    );
    context.clip();
    const atlas = this.animatedRowAtlas(state, layout.grid, view.rows.length, left, right);
    if (atlas !== null) {
      const visibleRows = new Set(view.rows.filter((row) => row !== null));
      let cacheAvailable = true;
      const slots: Array<number | null> = [];
      for (const row of view.rows) {
        if (row === null) {
          slots.push(null);
          continue;
        }
        const slot = this.cacheAnimatedRow(
          state,
          atlas,
          row,
          visibleRows,
          defaultBackground,
        );
        if (slot === null) {
          cacheAvailable = false;
          break;
        }
        slots.push(slot);
      }
      if (cacheAvailable) {
        for (let index = 0; index < slots.length; index += 1) {
          const slot = slots[index];
          if (slot === null || slot === undefined) {
            continue;
          }
          const sourceTop = Math.round(slot * this.lineHeight * this.pixelRatio);
          const sourceBottom = Math.round((slot + 1) * this.lineHeight * this.pixelRatio);
          context.drawImage(
            atlas.canvas,
            0,
            sourceTop,
            atlas.canvas.width,
            sourceBottom - sourceTop,
            left * this.cellWidth,
            top * this.lineHeight + index * this.lineHeight + fractionalPixels,
            atlas.canvas.width / this.pixelRatio,
            (sourceBottom - sourceTop) / this.pixelRatio,
          );
        }
        context.restore();
        return;
      }
    }
    for (let index = 0; index < view.rows.length; index += 1) {
      const row = view.rows[index];
      if (row === null || row === undefined) {
        continue;
      }
      const visualRow = top + index + fractionalPixels / this.lineHeight;
      this.drawRowBackgrounds(
        context,
        state,
        row,
        visualRow,
        left,
        right,
        "animated",
      );
    }
    for (let index = 0; index < view.rows.length; index += 1) {
      const row = view.rows[index];
      if (row === null || row === undefined) {
        continue;
      }
      const visualRow = top + index + fractionalPixels / this.lineHeight;
      for (let column = left; column < right; column += 1) {
        const cell = row.cells[column];
        if (cell !== undefined) {
          if (this.activeFrameStats !== null) {
            this.activeFrameStats.animatedContentCells += 1;
          }
          this.drawCellContent(context, state, cell, visualRow, column);
        }
      }
    }
    context.restore();
  }

  private animatedRowAtlas(
    state: NvimGridState,
    grid: number,
    capacity: number,
    left: number,
    right: number,
  ): AnimatedRowAtlas | null {
    const ownerDocument = this.canvas.ownerDocument;
    if (ownerDocument === null || ownerDocument === undefined) {
      return null;
    }
    const prior = this.animatedRowAtlases.get(grid);
    if (
      prior !== undefined &&
      prior.paletteRevision === state.paletteRevision &&
      prior.left === left &&
      prior.right === right &&
      prior.capacity === capacity
    ) {
      return prior;
    }

    const canvas = prior?.canvas ?? ownerDocument.createElement("canvas");
    const width = Math.max(1, Math.round((right - left) * this.cellWidth * this.pixelRatio));
    const height = Math.max(1, Math.round(capacity * this.lineHeight * this.pixelRatio));
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { alpha: false });
    if (context === null) {
      this.animatedRowAtlases.delete(grid);
      return null;
    }
    context.setTransform(
      this.pixelRatio,
      0,
      0,
      this.pixelRatio,
      -left * this.cellWidth * this.pixelRatio,
      0,
    );
    context.textBaseline = "top";
    const atlas = {
      canvas,
      context,
      paletteRevision: state.paletteRevision,
      left,
      right,
      capacity,
      slots: Array.from({ length: capacity }, () => null),
      rowSlots: new Map<GridRowSnapshot, number>(),
    };
    this.animatedRowAtlases.set(grid, atlas);
    return atlas;
  }

  private cacheAnimatedRow(
    state: NvimGridState,
    atlas: AnimatedRowAtlas,
    row: GridRowSnapshot,
    visibleRows: ReadonlySet<GridRowSnapshot>,
    defaultBackground: number,
  ): number | null {
    const priorSlot = atlas.rowSlots.get(row);
    if (priorSlot !== undefined) {
      if (this.activeFrameStats !== null) {
        this.activeFrameStats.animatedCacheHits += 1;
      }
      return priorSlot;
    }
    const slot = atlas.slots.findIndex(
      (cachedRow) => cachedRow === null || !visibleRows.has(cachedRow),
    );
    if (slot < 0) {
      return null;
    }
    const evicted = atlas.slots[slot];
    if (evicted !== null && evicted !== undefined) {
      atlas.rowSlots.delete(evicted);
    }
    atlas.slots[slot] = row;
    atlas.rowSlots.set(row, slot);

    const context = atlas.context;
    context.fillStyle = colorToCss(defaultBackground, FALLBACK_BACKGROUND);
    context.fillRect(
      atlas.left * this.cellWidth,
      slot * this.lineHeight,
      (atlas.right - atlas.left) * this.cellWidth,
      this.lineHeight,
    );
    this.drawRowBackgrounds(
      context,
      state,
      row,
      slot,
      atlas.left,
      atlas.right,
      "animated",
    );
    for (let column = atlas.left; column < atlas.right; column += 1) {
      const cell = row.cells[column];
      if (cell !== undefined) {
        if (this.activeFrameStats !== null) {
          this.activeFrameStats.animatedContentCells += 1;
        }
        this.drawCellContent(context, state, cell, slot, column);
      }
    }
    if (this.activeFrameStats !== null) {
      this.activeFrameStats.animatedCacheBuilds += 1;
    }
    return slot;
  }

  private drawRowBackgrounds(
    context: CanvasRenderingContext2D,
    state: NvimGridState,
    rowSnapshot: GridRowSnapshot,
    visualRow: number,
    left: number,
    right: number,
    kind: "animated" | "authoritative",
  ): void {
    let runStyle: CellDrawStyle | null = null;
    let runStart = left;
    const flush = (end: number): void => {
      if (runStyle === null || end <= runStart) {
        return;
      }
      context.fillStyle = runStyle.backgroundCss;
      context.fillRect(
        runStart * this.cellWidth,
        visualRow * this.lineHeight,
        (end - runStart) * this.cellWidth + 0.5,
        this.lineHeight,
      );
      if (this.activeFrameStats !== null) {
        this.activeFrameStats.backgroundFills += 1;
      }
    };
    for (let column = left; column < right; column += 1) {
      const cell = rowSnapshot.cells[column];
      if (cell === undefined) {
        flush(column);
        runStyle = null;
        runStart = column + 1;
        continue;
      }
      if (this.activeFrameStats !== null) {
        if (kind === "animated") {
          this.activeFrameStats.animatedBackgroundCells += 1;
        } else {
          this.activeFrameStats.authoritativeBackgroundCells += 1;
        }
      }
      const style = this.resolveDrawStyle(state, cell.highlightId);
      if (runStyle?.background !== style.background) {
        flush(column);
        runStyle = style;
        runStart = column;
      }
    }
    flush(right);
  }

  private drawCellContent(
    context: CanvasRenderingContext2D,
    state: NvimGridState,
    cell: GridCell,
    row: number,
    column: number,
  ): void {
    const style = this.resolveDrawStyle(state, cell.highlightId);
    const x = column * this.cellWidth;
    const y = row * this.lineHeight;

    if (!cell.continuation && cell.text.length > 0 && cell.text !== " ") {
      this.drawGlyph(context, cell.text, x, y, style);
    }
    this.drawDecorations(context, x, y, style);
  }

  private drawGlyph(
    context: CanvasRenderingContext2D,
    text: string,
    x: number,
    y: number,
    style: CellDrawStyle,
    foregroundCss = style.foregroundCss,
  ): void {
    if (this.activeFrameStats !== null) {
      this.activeFrameStats.glyphs += 1;
    }
    context.font = style.font;
    context.fillStyle = foregroundCss;
    context.fillText(text, x, y + Math.max(0, (this.lineHeight - FONT_SIZE) / 2));
  }

  private drawDecorations(
    context: CanvasRenderingContext2D,
    x: number,
    y: number,
    style: CellDrawStyle,
  ): void {
    if (!style.decorated) {
      return;
    }
    const highlight = style.highlight;
    if (this.activeFrameStats !== null) {
      this.activeFrameStats.decorations += 1;
    }

    context.save();
    context.strokeStyle = style.decorationCss;
    context.lineWidth = 1;

    if (highlight.strikethrough) {
      this.drawLine(context, x, y + Math.round(this.lineHeight * 0.52));
    }

    const underlineY = y + this.lineHeight - 2;
    if (highlight.undercurl) {
      context.beginPath();
      for (let offset = 0; offset <= this.cellWidth; offset += 1) {
        const waveY = underlineY + Math.sin((offset / Math.max(this.cellWidth, 1)) * Math.PI * 2);
        if (offset === 0) {
          context.moveTo(x, waveY);
        } else {
          context.lineTo(x + offset, waveY);
        }
      }
      context.stroke();
    } else {
      if (highlight.underdotted) {
        context.setLineDash([1, 2]);
      } else if (highlight.underdashed) {
        context.setLineDash([3, 2]);
      }
      if (highlight.underline || highlight.underdouble || highlight.underdotted || highlight.underdashed) {
        this.drawLine(context, x, underlineY);
      }
      if (highlight.underdouble) {
        this.drawLine(context, x, underlineY - 2);
      }
    }
    context.restore();
  }

  private drawLine(context: CanvasRenderingContext2D, x: number, y: number): void {
    context.beginPath();
    context.moveTo(x, y + 0.5);
    context.lineTo(x + this.cellWidth, y + 0.5);
    context.stroke();
  }

  private drawCursor(
    context: CanvasRenderingContext2D,
    state: NvimGridState,
    snapshot: NvimUiSnapshot,
    layouts: readonly ResolvedGridLayout[],
    defaultForeground: number,
  ): void {
    const cursor = snapshot.cursor;
    const grid = cursor === null ? undefined : snapshot.grids.get(cursor.grid);
    const layout = cursor === null ? undefined : layouts.find((candidate) => candidate.grid === cursor.grid);
    if (!this.focused || !snapshot.cursorVisible || cursor === null || grid === undefined || layout === undefined) {
      return;
    }
    const row = grid.rows[cursor.row];
    const cell = row?.cells[cursor.column];
    if (cell === undefined) {
      return;
    }

    const mode = snapshot.mode.cursorStyleEnabled ? snapshot.mode.current : null;
    const shape = mode?.cursorShape ?? "block";
    const percentage = Math.max(1, Math.min(100, mode?.cellPercentage ?? (shape === "block" ? 100 : 25)));
    const cellStyle = this.resolveDrawStyle(state, cell.highlightId);
    const cellForeground = cellStyle.foreground;
    const cellBackground = cellStyle.background;
    const cursorHighlight =
      mode?.attrId === undefined || mode.attrId === 0
        ? null
        : this.resolveDrawStyle(state, mode.attrId).highlight;
    const cursorColor = cursorHighlight?.background ?? cellForeground;
    const x = (layout.column + cursor.column) * this.cellWidth;
    const y = (layout.row + cursor.row) * this.lineHeight;

    context.save();
    context.beginPath();
    context.rect(
      layout.column * this.cellWidth,
      layout.row * this.lineHeight,
      layout.width * this.cellWidth,
      layout.height * this.lineHeight,
    );
    context.clip();
    context.fillStyle = colorToCss(cursorColor, defaultForeground);
    if (shape === "vertical") {
      context.fillRect(x, y, Math.max(1, (this.cellWidth * percentage) / 100), this.lineHeight);
    } else if (shape === "horizontal") {
      const height = Math.max(1, (this.lineHeight * percentage) / 100);
      context.fillRect(x, y + this.lineHeight - height, this.cellWidth, height);
    } else {
      context.fillRect(x, y, this.cellWidth, this.lineHeight);
      if (!cell.continuation && cell.text.trim().length > 0) {
        const inverseForeground = cursorHighlight?.foreground ?? cellBackground;
        this.drawGlyph(
          context,
          cell.text,
          x,
          y,
          cellStyle,
          colorToCss(inverseForeground, FALLBACK_FOREGROUND),
        );
      }
    }
    context.restore();
  }

  private renderCursorLayer(
    state: NvimGridState,
    snapshot: NvimUiSnapshot,
    layouts: readonly ResolvedGridLayout[],
    defaultForeground: number,
  ): void {
    const context = this.cursorContext;
    const canvas = this.cursorCanvas;
    if (context === null || canvas === null) {
      return;
    }

    context.save();
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.restore();
    context.save();
    context.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
    this.drawCursor(context, state, snapshot, layouts, defaultForeground);
    context.restore();
  }

  private prepareDrawStyles(
    state: NvimGridState,
    defaultForeground: number,
    defaultBackground: number,
  ): void {
    if (
      this.drawStyleState !== state ||
      this.drawStylePaletteRevision !== state.paletteRevision ||
      this.drawStyleForeground !== defaultForeground ||
      this.drawStyleBackground !== defaultBackground
    ) {
      this.cellDrawStyles.clear();
      this.drawStyleState = state;
      this.drawStylePaletteRevision = state.paletteRevision;
      this.drawStyleForeground = defaultForeground;
      this.drawStyleBackground = defaultBackground;
    }
  }

  private resolveDrawStyle(state: NvimGridState, id: number): CellDrawStyle {
    const cached = this.cellDrawStyles.get(id);
    if (cached !== undefined) {
      if (this.activeFrameStats !== null) {
        this.activeFrameStats.drawStyleCacheHits += 1;
      }
      return cached;
    }
    if (this.activeFrameStats !== null) {
      this.activeFrameStats.highlightLookups += 1;
    }
    const highlight = state.resolveHighlight(id);
    const foreground = highlight.foreground ?? this.drawStyleForeground;
    const background = blendRgb(
      highlight.background ?? this.drawStyleBackground,
      this.drawStyleBackground,
      highlight.blend,
    );
    const style = {
      highlight,
      foreground,
      foregroundCss: colorToCss(foreground, FALLBACK_FOREGROUND),
      background,
      backgroundCss: colorToCss(background, this.drawStyleBackground),
      decorationCss: colorToCss(highlight.special ?? foreground, foreground),
      font: `${highlight.italic ? "italic" : "normal"} ${highlight.bold ? "700" : "400"} ${FONT_SIZE}px ${FONT_FAMILY}`,
      decorated:
        highlight.underline ||
        highlight.undercurl ||
        highlight.underdouble ||
        highlight.underdotted ||
        highlight.underdashed ||
        highlight.strikethrough,
    };
    this.cellDrawStyles.set(id, style);
    return style;
  }
}
