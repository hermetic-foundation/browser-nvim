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
}

interface MutableGrid {
  readonly id: number;
  width: number;
  height: number;
  rows: MutableGridRow[];
}

const EMPTY_CELL: GridCell = Object.freeze({ text: " ", highlightId: 0, continuation: false });

export class NvimGridState {
  private readonly mutableGrids = new Map<number, MutableGrid>();
  private readonly mutableHighlights = new Map<number, HighlightDefinition>();
  private currentRevision = 0;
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
    const attributes = this.mutableHighlights.get(id)?.rgb ?? {};
    let foreground = attributes.foreground ?? this.currentDefaultColors?.foreground ?? null;
    let background = attributes.background ?? this.currentDefaultColors?.background ?? null;
    if (attributes.reverse === true) {
      [foreground, background] = [background, foreground];
    }

    return {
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
  }

  public snapshot(): NvimUiSnapshot {
    const grids = new Map<number, GridSnapshot>();
    for (const [id, grid] of this.mutableGrids) {
      grids.set(id, snapshotGrid(grid));
    }
    const primaryGrid = grids.get(PRIMARY_GRID_ID) ?? null;

    return {
      revision: this.currentRevision,
      grids,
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

    this.mutableGrids.set(id, { id, width, height, rows });
  }

  private applyGridClear(parameters: readonly unknown[]): void {
    const id = nonNegativeInteger(parameters[0]);
    const grid = id === null ? undefined : this.mutableGrids.get(id);
    if (grid !== undefined) {
      grid.rows = createRows(grid.width, grid.height);
    }
  }

  private applyGridDestroy(parameters: readonly unknown[]): void {
    const id = nonNegativeInteger(parameters[0]);
    if (id === null) {
      return;
    }
    this.mutableGrids.delete(id);
    if (this.currentCursor?.grid === id) {
      this.currentCursor = null;
    }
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
        row.cells[column] = { text: rawCell[0], highlightId, continuation: rawCell[0].length === 0 };
        column += 1;
      }
      if (column >= grid.width) {
        break;
      }
    }

    if (typeof parameters[4] === "boolean") {
      row.wrap = parameters[4];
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

    const sourceRows = grid.rows.map((row) => ({ cells: [...row.cells], wrap: row.wrap }));
    for (let row = top; row < bottom; row += 1) {
      for (let column = left; column < right; column += 1) {
        const sourceRow = row + rowDelta;
        const sourceColumn = column + columnDelta;
        if (sourceRow >= top && sourceRow < bottom && sourceColumn >= left && sourceColumn < right) {
          const source = sourceRows[sourceRow]?.cells[sourceColumn];
          const destination = grid.rows[row];
          if (source !== undefined && destination !== undefined) {
            destination.cells[column] = source;
          }
        }
      }
    }

    if (left === 0 && right === grid.width && columnDelta === 0) {
      for (let row = top; row < bottom; row += 1) {
        const sourceRow = row + rowDelta;
        if (sourceRow >= top && sourceRow < bottom) {
          const destination = grid.rows[row];
          const source = sourceRows[sourceRow];
          if (destination !== undefined && source !== undefined) {
            destination.wrap = source.wrap;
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
  }));
}

function snapshotGrid(grid: MutableGrid): GridSnapshot {
  const rows = grid.rows.map((row) => ({ cells: [...row.cells], wrap: row.wrap }));
  const textLines = rows.map((row) => row.cells.map((cell) => cell.text).join(""));
  return {
    id: grid.id,
    width: grid.width,
    height: grid.height,
    rows,
    textLines,
    text: textLines.join("\n"),
  };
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
