export const PRIMARY_GRID_ID = 1;

/** Buffers redraw tuples so consumers never observe state newer than Neovim's latest `flush`. */
export class FlushedRedrawBatcher {
  private pending: unknown[][] = [];

  public push(events: readonly unknown[]): readonly (readonly unknown[])[] {
    const commits: unknown[][] = [];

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
        this.pending.push([eventName, parameters]);
        if (eventName === "flush") {
          commits.push(this.pending);
          this.pending = [];
        }
      }
    }

    return commits;
  }

  public reset(): void {
    this.pending = [];
  }
}

export interface GridCell {
  readonly text: string;
  readonly highlightId: number;
  readonly continuation: boolean;
}

export interface GridRowSnapshot {
  readonly cells: readonly GridCell[];
  readonly wrap: boolean;
}

export interface GridSnapshot {
  readonly id: number;
  readonly width: number;
  readonly height: number;
  readonly rows: readonly GridRowSnapshot[];
  readonly textLines: readonly string[];
  readonly text: string;
}

export interface GridViewportMargins {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

export interface GridViewport {
  readonly window: unknown;
  readonly topline: number;
  readonly bottomline: number;
  readonly cursorLine: number;
  readonly cursorColumn: number;
  readonly lineCount: number;
  readonly scrollDelta: number | null;
}

interface GridPlacementBase {
  readonly grid: number;
  readonly window: unknown;
  readonly hidden: boolean;
  readonly margins: GridViewportMargins;
  readonly viewport: GridViewport | null;
}

export interface NormalGridPlacement extends GridPlacementBase {
  readonly kind: "window";
  readonly row: number;
  readonly column: number;
  readonly width: number;
  readonly height: number;
}

export interface FloatGridPlacement extends GridPlacementBase {
  readonly kind: "float";
  readonly anchor: "NW" | "NE" | "SW" | "SE";
  readonly anchorGrid: number;
  readonly anchorRow: number;
  readonly anchorColumn: number;
  readonly focusable: boolean;
  readonly zIndex: number;
}

export interface ExternalGridPlacement extends GridPlacementBase {
  readonly kind: "external";
}

export interface MessageGridPlacement extends GridPlacementBase {
  readonly kind: "message";
  readonly row: number;
  readonly scrolled: boolean;
  readonly separatorCharacter: string;
}

export type GridPlacement =
  | NormalGridPlacement
  | FloatGridPlacement
  | ExternalGridPlacement
  | MessageGridPlacement;

export interface DefaultColors {
  readonly foreground: number;
  readonly background: number;
  readonly special: number;
  readonly ctermForeground: number | null;
  readonly ctermBackground: number | null;
}

export interface HighlightAttributes {
  readonly foreground?: number;
  readonly background?: number;
  readonly special?: number;
  readonly reverse?: boolean;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly undercurl?: boolean;
  readonly underdouble?: boolean;
  readonly underdotted?: boolean;
  readonly underdashed?: boolean;
  readonly strikethrough?: boolean;
  readonly blend?: number;
  readonly url?: string;
}

export interface HighlightDefinition {
  readonly id: number;
  readonly rgb: HighlightAttributes;
  readonly info: readonly unknown[];
}

export interface ResolvedHighlight {
  readonly foreground: number | null;
  readonly background: number | null;
  readonly special: number | null;
  readonly reverse: boolean;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly undercurl: boolean;
  readonly underdouble: boolean;
  readonly underdotted: boolean;
  readonly underdashed: boolean;
  readonly strikethrough: boolean;
  readonly blend: number;
  readonly url: string | null;
}

export type CursorShape = "block" | "horizontal" | "vertical";

export interface ModeInfo {
  readonly cursorShape?: CursorShape;
  readonly cellPercentage?: number;
  readonly blinkWait?: number;
  readonly blinkOn?: number;
  readonly blinkOff?: number;
  readonly attrId?: number;
  readonly attrIdLm?: number;
  readonly shortName?: string;
  readonly name?: string;
}

export interface ModeState {
  readonly cursorStyleEnabled: boolean;
  readonly infos: readonly ModeInfo[];
  readonly name: string | null;
  readonly index: number | null;
  readonly current: ModeInfo | null;
}

export interface GridCursor {
  readonly grid: number;
  readonly row: number;
  readonly column: number;
}

export interface NvimUiSnapshot {
  readonly revision: number;
  readonly grids: ReadonlyMap<number, GridSnapshot>;
  readonly placements: ReadonlyMap<number, GridPlacement>;
  readonly primaryGrid: GridSnapshot | null;
  readonly primaryText: string;
  readonly highlights: ReadonlyMap<number, HighlightDefinition>;
  readonly defaultColors: DefaultColors | null;
  readonly cursor: GridCursor | null;
  readonly cursorVisible: boolean;
  readonly mode: ModeState;
  readonly mouseEnabled: boolean;
  readonly busy: boolean;
  readonly title: string;
  readonly bellCount: number;
  readonly visualBellCount: number;
}

interface MutableGridRow {
  cells: GridCell[];
  wrap: boolean;
  cachedSnapshot: { readonly row: GridRowSnapshot; readonly text: string } | null;
}

interface MutableGrid {
  readonly id: number;
  width: number;
  height: number;
  rows: MutableGridRow[];
  cachedSnapshot: GridSnapshot | null;
}

const EMPTY_CELL: GridCell = Object.freeze({ text: " ", highlightId: 0, continuation: false });
const EMPTY_VIEWPORT_MARGINS: GridViewportMargins = Object.freeze({
  top: 0,
  bottom: 0,
  left: 0,
  right: 0,
});

export class NvimGridState {
  private readonly mutableGrids = new Map<number, MutableGrid>();
  private readonly mutableHighlights = new Map<number, HighlightDefinition>();
  private readonly resolvedHighlights = new Map<number, ResolvedHighlight>();
  private readonly mutablePlacements = new Map<number, GridPlacement>();
  private cachedSnapshot: NvimUiSnapshot | null = null;
  private currentRevision = 0;
  private currentPaletteRevision = 0;
  private currentDefaultColors: DefaultColors | null = null;
  private currentCursor: GridCursor | null = null;
  private cursorStyleEnabled = false;
  private modeInfos: readonly ModeInfo[] = [];
  private modeName: string | null = null;
  private modeIndex: number | null = null;
  private currentMouseEnabled = false;
  private currentBusy = false;
  private currentTitle = "";
  private currentBellCount = 0;
  private currentVisualBellCount = 0;

  public get revision(): number {
    return this.currentRevision;
  }

  public get paletteRevision(): number {
    return this.currentPaletteRevision;
  }

  public get defaultColors(): DefaultColors | null {
    return this.currentDefaultColors;
  }

  public get cursor(): GridCursor | null {
    return this.currentCursor;
  }

  public get cursorVisible(): boolean {
    return this.currentCursor !== null && !this.currentBusy;
  }

  public get mouseEnabled(): boolean {
    return this.currentMouseEnabled;
  }

  public get busy(): boolean {
    return this.currentBusy;
  }

  public get title(): string {
    return this.currentTitle;
  }

  public get bellCount(): number {
    return this.currentBellCount;
  }

  public get visualBellCount(): number {
    return this.currentVisualBellCount;
  }

  public get mode(): ModeState {
    return this.createModeSnapshot();
  }

  public get primaryGrid(): GridSnapshot | null {
    return this.getGrid(PRIMARY_GRID_ID);
  }

  public get primaryText(): string {
    return this.primaryGrid?.text ?? "";
  }

  public applyRedraw(events: readonly unknown[]): number | null {
    this.cachedSnapshot = null;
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
          this.currentRevision += 1;
          flushed = true;
        } else {
          this.applyEvent(eventName, parameters);
        }
      }
    }

    return flushed ? this.currentRevision : null;
  }

  public getGrid(id: number): GridSnapshot | null {
    const grid = this.mutableGrids.get(id);
    return grid === undefined ? null : snapshotGrid(grid);
  }

  public getHighlight(id: number): HighlightDefinition | null {
    return this.mutableHighlights.get(id) ?? null;
  }

  public resolveHighlight(id: number): ResolvedHighlight {
    const cached = this.resolvedHighlights.get(id);
    if (cached !== undefined) {
      return cached;
    }
    const attributes = this.mutableHighlights.get(id)?.rgb ?? {};
    let foreground = attributes.foreground ?? this.currentDefaultColors?.foreground ?? null;
    let background = attributes.background ?? this.currentDefaultColors?.background ?? null;
    if (attributes.reverse === true) {
      [foreground, background] = [background, foreground];
    }

    const resolved = {
      foreground,
      background,
      special: attributes.special ?? this.currentDefaultColors?.special ?? null,
      reverse: attributes.reverse ?? false,
      bold: attributes.bold ?? false,
      italic: attributes.italic ?? false,
      underline: attributes.underline ?? false,
      undercurl: attributes.undercurl ?? false,
      underdouble: attributes.underdouble ?? false,
      underdotted: attributes.underdotted ?? false,
      underdashed: attributes.underdashed ?? false,
      strikethrough: attributes.strikethrough ?? false,
      blend: attributes.blend ?? 0,
      url: attributes.url ?? null,
    };
    this.resolvedHighlights.set(id, resolved);
    return resolved;
  }

  public snapshot(): NvimUiSnapshot {
    if (this.cachedSnapshot !== null) {
      return this.cachedSnapshot;
    }
    const grids = new Map<number, GridSnapshot>();
    for (const [id, grid] of this.mutableGrids) {
      grids.set(id, snapshotGrid(grid));
    }
    const primaryGrid = grids.get(PRIMARY_GRID_ID) ?? null;

    const snapshot = {
      revision: this.currentRevision,
      grids,
      placements: new Map(this.mutablePlacements),
      primaryGrid,
      primaryText: primaryGrid?.text ?? "",
      highlights: new Map(this.mutableHighlights),
      defaultColors: this.currentDefaultColors,
      cursor: this.currentCursor,
      cursorVisible: this.cursorVisible,
      mode: this.createModeSnapshot(),
      mouseEnabled: this.currentMouseEnabled,
      busy: this.currentBusy,
      title: this.currentTitle,
      bellCount: this.currentBellCount,
      visualBellCount: this.currentVisualBellCount,
    };
    this.cachedSnapshot = snapshot;
    return snapshot;
  }

  private applyEvent(name: string, parameters: readonly unknown[]): void {
    switch (name) {
      case "default_colors_set":
        this.applyDefaultColors(parameters);
        break;
      case "hl_attr_define":
        this.applyHighlight(parameters);
        break;
      case "grid_resize":
        this.applyGridResize(parameters);
        break;
      case "grid_clear":
        this.applyGridClear(parameters);
        break;
      case "grid_destroy":
        this.applyGridDestroy(parameters);
        break;
      case "win_pos":
        this.applyWindowPosition(parameters);
        break;
      case "win_float_pos":
        this.applyFloatPosition(parameters);
        break;
      case "win_external_pos":
        this.applyExternalPosition(parameters);
        break;
      case "win_hide":
        this.applyWindowHidden(parameters);
        break;
      case "win_close":
        this.applyWindowClose(parameters);
        break;
      case "msg_set_pos":
        this.applyMessagePosition(parameters);
        break;
      case "win_viewport":
        this.applyViewport(parameters);
        break;
      case "win_viewport_margins":
        this.applyViewportMargins(parameters);
        break;
      case "grid_line":
        this.applyGridLine(parameters);
        break;
      case "grid_cursor_goto":
        this.applyCursor(parameters);
        break;
      case "grid_scroll":
        this.applyGridScroll(parameters);
        break;
      case "mode_info_set":
        this.applyModeInfo(parameters);
        break;
      case "mode_change":
        this.applyModeChange(parameters);
        break;
      case "mouse_on":
        this.currentMouseEnabled = true;
        break;
      case "mouse_off":
        this.currentMouseEnabled = false;
        break;
      case "busy_start":
        this.currentBusy = true;
        break;
      case "busy_stop":
        this.currentBusy = false;
        break;
      case "set_title":
        if (typeof parameters[0] === "string") {
          this.currentTitle = parameters[0];
        }
        break;
      case "bell":
        this.currentBellCount += 1;
        break;
      case "visual_bell":
        this.currentVisualBellCount += 1;
        break;
      default:
        break;
    }
  }

  private applyDefaultColors(parameters: readonly unknown[]): void {
    const foreground = integer(parameters[0]);
    const background = integer(parameters[1]);
    const special = integer(parameters[2]);
    if (foreground === null || background === null || special === null) {
      return;
    }

    this.currentDefaultColors = {
      foreground,
      background,
      special,
      ctermForeground: integer(parameters[3]),
      ctermBackground: integer(parameters[4]),
    };
    this.currentPaletteRevision += 1;
    this.resolvedHighlights.clear();
  }

  private applyHighlight(parameters: readonly unknown[]): void {
    const id = nonNegativeInteger(parameters[0]);
    const attributes = record(parameters[1]);
    if (id === null || attributes === null) {
      return;
    }

    const info = Array.isArray(parameters[3]) ? [...parameters[3]] : [];
    this.mutableHighlights.set(id, {
      id,
      rgb: parseHighlightAttributes(attributes),
      info,
    });
    this.currentPaletteRevision += 1;
    this.resolvedHighlights.delete(id);
  }

  private applyGridResize(parameters: readonly unknown[]): void {
    const id = nonNegativeInteger(parameters[0]);
    const width = nonNegativeInteger(parameters[1]);
    const height = nonNegativeInteger(parameters[2]);
    if (id === null || width === null || height === null) {
      return;
    }

    const previous = this.mutableGrids.get(id);
    const rows = createRows(width, height);
    if (previous !== undefined) {
      const copiedHeight = Math.min(previous.height, height);
      const copiedWidth = Math.min(previous.width, width);
      for (let row = 0; row < copiedHeight; row += 1) {
        const previousRow = previous.rows[row];
        const nextRow = rows[row];
        if (previousRow === undefined || nextRow === undefined) {
          continue;
        }
        nextRow.wrap = previousRow.wrap;
        for (let column = 0; column < copiedWidth; column += 1) {
          nextRow.cells[column] = previousRow.cells[column] ?? EMPTY_CELL;
        }
      }
    }

    this.mutableGrids.set(id, { id, width, height, rows, cachedSnapshot: null });
  }

  private applyGridClear(parameters: readonly unknown[]): void {
    const id = nonNegativeInteger(parameters[0]);
    const grid = id === null ? undefined : this.mutableGrids.get(id);
    if (grid !== undefined) {
      grid.rows = createRows(grid.width, grid.height);
      grid.cachedSnapshot = null;
    }
  }

  private applyGridDestroy(parameters: readonly unknown[]): void {
    const id = nonNegativeInteger(parameters[0]);
    if (id === null) {
      return;
    }
    this.mutableGrids.delete(id);
    this.mutablePlacements.delete(id);
    if (this.currentCursor?.grid === id) {
      this.currentCursor = null;
    }
  }

  private placementMetadata(grid: number): Pick<GridPlacementBase, "margins" | "viewport"> {
    const previous = this.mutablePlacements.get(grid);
    return {
      margins: previous?.margins ?? EMPTY_VIEWPORT_MARGINS,
      viewport: previous?.viewport ?? null,
    };
  }

  private applyWindowPosition(parameters: readonly unknown[]): void {
    const grid = nonNegativeInteger(parameters[0]);
    const row = nonNegativeInteger(parameters[2]);
    const column = nonNegativeInteger(parameters[3]);
    const width = positiveInteger(parameters[4]);
    const height = positiveInteger(parameters[5]);
    if (grid === null || row === null || column === null || width === null || height === null) {
      return;
    }
    this.mutablePlacements.set(grid, {
      kind: "window",
      grid,
      window: parameters[1],
      row,
      column,
      width,
      height,
      hidden: false,
      ...this.placementMetadata(grid),
    });
  }

  private applyFloatPosition(parameters: readonly unknown[]): void {
    const grid = nonNegativeInteger(parameters[0]);
    const anchor = parameters[2];
    const anchorGrid = nonNegativeInteger(parameters[3]);
    const anchorRow = finiteNumber(parameters[4]);
    const anchorColumn = finiteNumber(parameters[5]);
    const focusable = parameters[6];
    const zIndex = nonNegativeInteger(parameters[7]);
    if (
      grid === null ||
      (anchor !== "NW" && anchor !== "NE" && anchor !== "SW" && anchor !== "SE") ||
      anchorGrid === null ||
      anchorRow === null ||
      anchorColumn === null ||
      typeof focusable !== "boolean" ||
      zIndex === null
    ) {
      return;
    }
    this.mutablePlacements.set(grid, {
      kind: "float",
      grid,
      window: parameters[1],
      anchor,
      anchorGrid,
      anchorRow,
      anchorColumn,
      focusable,
      zIndex,
      hidden: false,
      ...this.placementMetadata(grid),
    });
  }

  private applyExternalPosition(parameters: readonly unknown[]): void {
    const grid = nonNegativeInteger(parameters[0]);
    if (grid === null) {
      return;
    }
    this.mutablePlacements.set(grid, {
      kind: "external",
      grid,
      window: parameters[1],
      hidden: false,
      ...this.placementMetadata(grid),
    });
  }

  private applyWindowHidden(parameters: readonly unknown[]): void {
    const grid = nonNegativeInteger(parameters[0]);
    const placement = grid === null ? undefined : this.mutablePlacements.get(grid);
    if (grid !== null && placement !== undefined) {
      this.mutablePlacements.set(grid, { ...placement, hidden: true });
    }
  }

  private applyWindowClose(parameters: readonly unknown[]): void {
    const grid = nonNegativeInteger(parameters[0]);
    if (grid !== null) {
      this.mutablePlacements.delete(grid);
    }
  }

  private applyMessagePosition(parameters: readonly unknown[]): void {
    const grid = nonNegativeInteger(parameters[0]);
    const row = nonNegativeInteger(parameters[1]);
    const scrolled = parameters[2];
    const separatorCharacter = parameters[3];
    if (
      grid === null ||
      row === null ||
      typeof scrolled !== "boolean" ||
      typeof separatorCharacter !== "string"
    ) {
      return;
    }
    this.mutablePlacements.set(grid, {
      kind: "message",
      grid,
      window: null,
      row,
      scrolled,
      separatorCharacter,
      hidden: false,
      ...this.placementMetadata(grid),
    });
  }

  private applyViewport(parameters: readonly unknown[]): void {
    const grid = nonNegativeInteger(parameters[0]);
    const topline = nonNegativeInteger(parameters[2]);
    const bottomline = nonNegativeInteger(parameters[3]);
    const cursorLine = nonNegativeInteger(parameters[4]);
    const cursorColumn = nonNegativeInteger(parameters[5]);
    const lineCount = nonNegativeInteger(parameters[6]);
    const rawScrollDelta = parameters[7];
    const scrollDelta = rawScrollDelta === undefined ? null : finiteNumber(rawScrollDelta);
    if (
      grid === null ||
      topline === null ||
      bottomline === null ||
      cursorLine === null ||
      cursorColumn === null ||
      lineCount === null ||
      (rawScrollDelta !== undefined && scrollDelta === null)
    ) {
      return;
    }
    const placement = this.mutablePlacements.get(grid);
    if (placement === undefined) {
      return;
    }
    this.mutablePlacements.set(grid, {
      ...placement,
      viewport: {
        window: parameters[1],
        topline,
        bottomline,
        cursorLine,
        cursorColumn,
        lineCount,
        scrollDelta,
      },
    });
  }

  private applyViewportMargins(parameters: readonly unknown[]): void {
    const grid = nonNegativeInteger(parameters[0]);
    const top = nonNegativeInteger(parameters[2]);
    const bottom = nonNegativeInteger(parameters[3]);
    const left = nonNegativeInteger(parameters[4]);
    const right = nonNegativeInteger(parameters[5]);
    if (grid === null || top === null || bottom === null || left === null || right === null) {
      return;
    }
    const placement = this.mutablePlacements.get(grid);
    if (placement === undefined) {
      return;
    }
    this.mutablePlacements.set(grid, { ...placement, margins: { top, bottom, left, right } });
  }

  private applyGridLine(parameters: readonly unknown[]): void {
    const id = nonNegativeInteger(parameters[0]);
    const rowIndex = nonNegativeInteger(parameters[1]);
    const columnStart = nonNegativeInteger(parameters[2]);
    const cellUpdates = parameters[3];
    if (id === null || rowIndex === null || columnStart === null || !Array.isArray(cellUpdates)) {
      return;
    }

    const grid = this.mutableGrids.get(id);
    const row = grid?.rows[rowIndex];
    if (grid === undefined || row === undefined || columnStart >= grid.width) {
      return;
    }

    let column = columnStart;
    let highlightId = 0;
    for (const rawCell of cellUpdates) {
      if (!Array.isArray(rawCell) || typeof rawCell[0] !== "string") {
        continue;
      }
      const explicitHighlight = nonNegativeInteger(rawCell[1]);
      if (explicitHighlight !== null) {
        highlightId = explicitHighlight;
      }
      const repeat = positiveInteger(rawCell[2]) ?? 1;
      for (let count = 0; count < repeat && column < grid.width; count += 1) {
        const prior = row.cells[column];
        if (prior?.text !== rawCell[0] || prior.highlightId !== highlightId) {
          row.cells[column] = { text: rawCell[0], highlightId, continuation: rawCell[0].length === 0 };
          row.cachedSnapshot = null;
          grid.cachedSnapshot = null;
        }
        column += 1;
      }
      if (column >= grid.width) {
        break;
      }
    }

    if (typeof parameters[4] === "boolean" && parameters[4] !== row.wrap) {
      row.wrap = parameters[4];
      row.cachedSnapshot = null;
      grid.cachedSnapshot = null;
    }
  }

  private applyCursor(parameters: readonly unknown[]): void {
    const grid = nonNegativeInteger(parameters[0]);
    const row = nonNegativeInteger(parameters[1]);
    const column = nonNegativeInteger(parameters[2]);
    if (grid !== null && row !== null && column !== null) {
      this.currentCursor = { grid, row, column };
    }
  }

  private applyGridScroll(parameters: readonly unknown[]): void {
    const id = nonNegativeInteger(parameters[0]);
    const topValue = nonNegativeInteger(parameters[1]);
    const bottomValue = nonNegativeInteger(parameters[2]);
    const leftValue = nonNegativeInteger(parameters[3]);
    const rightValue = nonNegativeInteger(parameters[4]);
    const rowDelta = integer(parameters[5]);
    const columnDelta = integer(parameters[6]);
    if (
      id === null ||
      topValue === null ||
      bottomValue === null ||
      leftValue === null ||
      rightValue === null ||
      rowDelta === null ||
      columnDelta === null
    ) {
      return;
    }

    const grid = this.mutableGrids.get(id);
    if (grid === undefined) {
      return;
    }
    const top = Math.min(topValue, grid.height);
    const bottom = Math.min(bottomValue, grid.height);
    const left = Math.min(leftValue, grid.width);
    const right = Math.min(rightValue, grid.width);
    if (top >= bottom || left >= right || (rowDelta === 0 && columnDelta === 0)) {
      return;
    }

    // Snapshot only the affected rows before writing, so overlapping copies
    // remain safe and existing immutable row snapshots can be reused.
    const sourceRows = grid.rows.slice(top, bottom).map((row) => snapshotRow(row).row);
    for (let row = top; row < bottom; row += 1) {
      for (let column = left; column < right; column += 1) {
        const sourceRow = row + rowDelta;
        const sourceColumn = column + columnDelta;
        if (sourceRow >= top && sourceRow < bottom && sourceColumn >= left && sourceColumn < right) {
          const source = sourceRows[sourceRow - top]?.cells[sourceColumn];
          const destination = grid.rows[row];
          if (source !== undefined && destination !== undefined && destination.cells[column] !== source) {
            destination.cells[column] = source;
            destination.cachedSnapshot = null;
            grid.cachedSnapshot = null;
          }
        }
      }
    }

    if (left === 0 && right === grid.width && columnDelta === 0) {
      for (let row = top; row < bottom; row += 1) {
        const sourceRow = row + rowDelta;
        if (sourceRow >= top && sourceRow < bottom) {
          const destination = grid.rows[row];
          const source = sourceRows[sourceRow - top];
          if (destination !== undefined && source !== undefined && destination.wrap !== source.wrap) {
            destination.wrap = source.wrap;
            destination.cachedSnapshot = null;
            grid.cachedSnapshot = null;
          }
        }
      }
    }
  }

  private applyModeInfo(parameters: readonly unknown[]): void {
    if (typeof parameters[0] !== "boolean" || !Array.isArray(parameters[1])) {
      return;
    }
    this.cursorStyleEnabled = parameters[0];
    this.modeInfos = parameters[1].map(parseModeInfo);
  }

  private applyModeChange(parameters: readonly unknown[]): void {
    const name = parameters[0];
    const index = nonNegativeInteger(parameters[1]);
    if (typeof name === "string" && index !== null) {
      this.modeName = name;
      this.modeIndex = index;
    }
  }

  private createModeSnapshot(): ModeState {
    return {
      cursorStyleEnabled: this.cursorStyleEnabled,
      infos: this.modeInfos,
      name: this.modeName,
      index: this.modeIndex,
      current: this.modeIndex === null ? null : (this.modeInfos[this.modeIndex] ?? null),
    };
  }
}

function createRows(width: number, height: number): MutableGridRow[] {
  return Array.from({ length: height }, () => ({
    cells: Array.from({ length: width }, () => EMPTY_CELL),
    wrap: false,
    cachedSnapshot: null,
  }));
}

function snapshotRow(row: MutableGridRow): NonNullable<MutableGridRow["cachedSnapshot"]> {
  if (row.cachedSnapshot === null) {
    row.cachedSnapshot = {
      row: { cells: [...row.cells], wrap: row.wrap },
      text: row.cells.map((cell) => cell.text).join(""),
    };
  }
  return row.cachedSnapshot;
}

function snapshotGrid(grid: MutableGrid): GridSnapshot {
  if (grid.cachedSnapshot !== null) {
    return grid.cachedSnapshot;
  }
  const snapshots = grid.rows.map(snapshotRow);
  const rows = snapshots.map((snapshot) => snapshot.row);
  const textLines = snapshots.map((snapshot) => snapshot.text);
  grid.cachedSnapshot = {
    id: grid.id,
    width: grid.width,
    height: grid.height,
    rows,
    textLines,
    text: textLines.join("\n"),
  };
  return grid.cachedSnapshot;
}

function parseHighlightAttributes(value: Record<string, unknown>): HighlightAttributes {
  const result: {
    foreground?: number;
    background?: number;
    special?: number;
    reverse?: boolean;
    bold?: boolean;
    italic?: boolean;
    underline?: boolean;
    undercurl?: boolean;
    underdouble?: boolean;
    underdotted?: boolean;
    underdashed?: boolean;
    strikethrough?: boolean;
    blend?: number;
    url?: string;
  } = {};

  assignInteger(result, "foreground", value.foreground);
  assignInteger(result, "background", value.background);
  assignInteger(result, "special", value.special);
  assignBoolean(result, "reverse", value.reverse);
  assignBoolean(result, "bold", value.bold);
  assignBoolean(result, "italic", value.italic);
  assignBoolean(result, "underline", value.underline);
  assignBoolean(result, "undercurl", value.undercurl);
  assignBoolean(result, "underdouble", value.underdouble);
  assignBoolean(result, "underdotted", value.underdotted);
  assignBoolean(result, "underdashed", value.underdashed);
  assignBoolean(result, "strikethrough", value.strikethrough);
  const blend = integer(value.blend);
  if (blend !== null) {
    result.blend = Math.max(0, Math.min(100, blend));
  }
  if (typeof value.url === "string") {
    result.url = value.url;
  }
  return result;
}

function parseModeInfo(value: unknown): ModeInfo {
  const source = record(value);
  if (source === null) {
    return {};
  }
  const result: {
    cursorShape?: CursorShape;
    cellPercentage?: number;
    blinkWait?: number;
    blinkOn?: number;
    blinkOff?: number;
    attrId?: number;
    attrIdLm?: number;
    shortName?: string;
    name?: string;
  } = {};
  if (source.cursor_shape === "block" || source.cursor_shape === "horizontal" || source.cursor_shape === "vertical") {
    result.cursorShape = source.cursor_shape;
  }
  assignRenamedInteger(result, "cellPercentage", source.cell_percentage);
  assignRenamedInteger(result, "blinkWait", source.blinkwait);
  assignRenamedInteger(result, "blinkOn", source.blinkon);
  assignRenamedInteger(result, "blinkOff", source.blinkoff);
  assignRenamedInteger(result, "attrId", source.attr_id);
  assignRenamedInteger(result, "attrIdLm", source.attr_id_lm);
  if (typeof source.short_name === "string") {
    result.shortName = source.short_name;
  }
  if (typeof source.name === "string") {
    result.name = source.name;
  }
  return result;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function integer(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegativeInteger(value: unknown): number | null {
  const parsed = integer(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function positiveInteger(value: unknown): number | null {
  const parsed = integer(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function assignInteger<Key extends "foreground" | "background" | "special">(
  target: Partial<Record<Key, number>>,
  key: Key,
  value: unknown,
): void {
  const parsed = integer(value);
  if (parsed !== null) {
    target[key] = parsed;
  }
}

function assignBoolean<
  Key extends
    | "reverse"
    | "bold"
    | "italic"
    | "underline"
    | "undercurl"
    | "underdouble"
    | "underdotted"
    | "underdashed"
    | "strikethrough",
>(target: Partial<Record<Key, boolean>>, key: Key, value: unknown): void {
  if (typeof value === "boolean") {
    target[key] = value;
  }
}

function assignRenamedInteger<
  Key extends "cellPercentage" | "blinkWait" | "blinkOn" | "blinkOff" | "attrId" | "attrIdLm",
>(target: Partial<Record<Key, number>>, key: Key, value: unknown): void {
  const parsed = nonNegativeInteger(value);
  if (parsed !== null) {
    target[key] = parsed;
  }
}
