import { MAX_GRID_COLUMNS, MAX_GRID_ROWS, MIN_GRID_COLUMNS, MIN_GRID_ROWS } from "../shared/protocol";
import type { GridCell, NvimUiSnapshot, ResolvedHighlight } from "./grid";
import { NvimGridState, PRIMARY_GRID_ID } from "./grid";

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

export interface RendererMetrics extends GridDimensions {
  readonly cellWidth: number;
  readonly lineHeight: number;
  readonly pixelRatio: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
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

export class CanvasGridRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private readonly cursorCanvas: HTMLCanvasElement | null;
  private readonly cursorContext: CanvasRenderingContext2D | null;
  private cellWidth: number;
  private viewportWidth = 1;
  private viewportHeight = 1;
  private pixelRatio = 1;
  private columns = MIN_GRID_COLUMNS;
  private rows = MIN_GRID_ROWS;
  private focused = true;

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
      lineHeight: LINE_HEIGHT,
      pixelRatio: this.pixelRatio,
      viewportWidth: this.viewportWidth,
      viewportHeight: this.viewportHeight,
    };
  }

  public updateViewport(width: number, height: number, pixelRatio = window.devicePixelRatio || 1): GridDimensions {
    this.viewportWidth = Math.max(1, width);
    this.viewportHeight = Math.max(1, height);
    this.pixelRatio = Math.max(1, pixelRatio);

    this.context.font = `${FONT_SIZE}px ${FONT_FAMILY}`;
    this.cellWidth = Math.max(1, this.context.measureText("M").width);
    const dimensions = clampGridDimensions(this.viewportWidth / this.cellWidth, this.viewportHeight / LINE_HEIGHT);
    this.columns = dimensions.columns;
    this.rows = dimensions.rows;

    const backingWidth = Math.max(1, Math.ceil(this.viewportWidth * this.pixelRatio));
    const backingHeight = Math.max(1, Math.ceil(this.viewportHeight * this.pixelRatio));
    if (this.canvas.width !== backingWidth || this.canvas.height !== backingHeight) {
      this.canvas.width = backingWidth;
      this.canvas.height = backingHeight;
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
    const row = Math.floor((clientY - bounds.top) / LINE_HEIGHT);
    return {
      column: Math.max(0, Math.min(this.columns - 1, column)),
      row: Math.max(0, Math.min(this.rows - 1, row)),
    };
  }

  public render(state: NvimGridState): NvimUiSnapshot {
    const snapshot = state.snapshot();
    const defaultForeground = snapshot.defaultColors?.foreground ?? FALLBACK_FOREGROUND;
    const defaultBackground = snapshot.defaultColors?.background ?? FALLBACK_BACKGROUND;
    const context = this.context;

    context.save();
    context.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
    context.fillStyle = colorToCss(defaultBackground, FALLBACK_BACKGROUND);
    context.fillRect(0, 0, this.viewportWidth, this.viewportHeight);

    const grid = snapshot.primaryGrid;
    if (grid !== null) {
      this.columns = grid.width;
      this.rows = grid.height;
      context.beginPath();
      context.rect(0, 0, Math.min(this.viewportWidth, grid.width * this.cellWidth), Math.min(this.viewportHeight, grid.height * LINE_HEIGHT));
      context.clip();

      for (let rowIndex = 0; rowIndex < grid.rows.length; rowIndex += 1) {
        const row = grid.rows[rowIndex];
        if (row === undefined) {
          continue;
        }
        for (let column = 0; column < row.cells.length; column += 1) {
          const cell = row.cells[column];
          if (cell !== undefined) {
            this.drawCellBackground(context, state, cell, rowIndex, column, defaultBackground);
          }
        }
      }
      for (let rowIndex = 0; rowIndex < grid.rows.length; rowIndex += 1) {
        const row = grid.rows[rowIndex];
        if (row === undefined) {
          continue;
        }
        for (let column = 0; column < row.cells.length; column += 1) {
          const cell = row.cells[column];
          if (cell !== undefined) {
            this.drawCellContent(context, state, cell, rowIndex, column, defaultForeground);
          }
        }
      }
      if (this.cursorContext === null) {
        this.drawCursor(context, state, snapshot, defaultForeground, defaultBackground);
      }
    }
    context.restore();
    this.renderCursorLayer(state, snapshot, defaultForeground, defaultBackground);
    return snapshot;
  }

  private drawCellBackground(
    context: CanvasRenderingContext2D,
    state: NvimGridState,
    cell: GridCell,
    row: number,
    column: number,
    defaultBackground: number,
  ): void {
    const highlight = state.resolveHighlight(cell.highlightId);
    const rawBackground = highlight.background ?? defaultBackground;
    const background = blendRgb(rawBackground, defaultBackground, highlight.blend);
    const x = column * this.cellWidth;
    const y = row * LINE_HEIGHT;

    context.fillStyle = colorToCss(background, defaultBackground);
    context.fillRect(x, y, this.cellWidth + 0.5, LINE_HEIGHT);
  }

  private drawCellContent(
    context: CanvasRenderingContext2D,
    state: NvimGridState,
    cell: GridCell,
    row: number,
    column: number,
    defaultForeground: number,
  ): void {
    const highlight = state.resolveHighlight(cell.highlightId);
    const foreground = highlight.foreground ?? defaultForeground;
    const x = column * this.cellWidth;
    const y = row * LINE_HEIGHT;

    if (!cell.continuation && cell.text.length > 0 && cell.text !== " ") {
      this.drawGlyph(context, cell.text, x, y, foreground, highlight);
    }
    this.drawDecorations(context, x, y, highlight, foreground);
  }

  private drawGlyph(
    context: CanvasRenderingContext2D,
    text: string,
    x: number,
    y: number,
    foreground: number,
    highlight: ResolvedHighlight,
  ): void {
    const style = highlight.italic ? "italic" : "normal";
    const weight = highlight.bold ? "700" : "400";
    context.font = `${style} ${weight} ${FONT_SIZE}px ${FONT_FAMILY}`;
    context.fillStyle = colorToCss(foreground, FALLBACK_FOREGROUND);
    context.fillText(text, x, y + Math.max(0, (LINE_HEIGHT - FONT_SIZE) / 2));
  }

  private drawDecorations(
    context: CanvasRenderingContext2D,
    x: number,
    y: number,
    highlight: ResolvedHighlight,
    foreground: number,
  ): void {
    if (
      !highlight.underline &&
      !highlight.undercurl &&
      !highlight.underdouble &&
      !highlight.underdotted &&
      !highlight.underdashed &&
      !highlight.strikethrough
    ) {
      return;
    }

    const color = highlight.special ?? foreground;
    context.save();
    context.strokeStyle = colorToCss(color, foreground);
    context.lineWidth = 1;

    if (highlight.strikethrough) {
      this.drawLine(context, x, y + Math.round(LINE_HEIGHT * 0.52));
    }

    const underlineY = y + LINE_HEIGHT - 2;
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
    defaultForeground: number,
    defaultBackground: number,
  ): void {
    const cursor = snapshot.cursor;
    const grid = snapshot.primaryGrid;
    if (!this.focused || !snapshot.cursorVisible || cursor?.grid !== PRIMARY_GRID_ID || grid === null) {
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
    const cellHighlight = state.resolveHighlight(cell.highlightId);
    const cellForeground = cellHighlight.foreground ?? defaultForeground;
    const cellBackground = blendRgb(
      cellHighlight.background ?? defaultBackground,
      defaultBackground,
      cellHighlight.blend,
    );
    const cursorHighlight = mode?.attrId === undefined || mode.attrId === 0 ? null : state.resolveHighlight(mode.attrId);
    const cursorColor = cursorHighlight?.background ?? cellForeground;
    const x = cursor.column * this.cellWidth;
    const y = cursor.row * LINE_HEIGHT;

    context.fillStyle = colorToCss(cursorColor, defaultForeground);
    if (shape === "vertical") {
      context.fillRect(x, y, Math.max(1, (this.cellWidth * percentage) / 100), LINE_HEIGHT);
    } else if (shape === "horizontal") {
      const height = Math.max(1, (LINE_HEIGHT * percentage) / 100);
      context.fillRect(x, y + LINE_HEIGHT - height, this.cellWidth, height);
    } else {
      context.fillRect(x, y, this.cellWidth, LINE_HEIGHT);
      if (!cell.continuation && cell.text.trim().length > 0) {
        const inverseForeground = cursorHighlight?.foreground ?? cellBackground;
        this.drawGlyph(context, cell.text, x, y, inverseForeground, cellHighlight);
      }
    }
  }

  private renderCursorLayer(
    state: NvimGridState,
    snapshot: NvimUiSnapshot,
    defaultForeground: number,
    defaultBackground: number,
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
    const grid = snapshot.primaryGrid;
    if (grid !== null) {
      context.beginPath();
      context.rect(
        0,
        0,
        Math.min(this.viewportWidth, grid.width * this.cellWidth),
        Math.min(this.viewportHeight, grid.height * LINE_HEIGHT),
      );
      context.clip();
      this.drawCursor(context, state, snapshot, defaultForeground, defaultBackground);
    }
    context.restore();
  }
}
