import {
  PRIMARY_GRID_ID,
  type GridPlacement,
  type GridViewportMargins,
  type NvimUiSnapshot,
} from "./grid";

export interface ResolvedGridLayout {
  readonly grid: number;
  readonly kind: "root" | GridPlacement["kind"];
  readonly row: number;
  readonly column: number;
  readonly width: number;
  readonly height: number;
  readonly zIndex: number;
  readonly margins: GridViewportMargins;
}

export interface ScreenGridPoint {
  readonly row: number;
  readonly column: number;
}

export interface HitGridPoint extends ScreenGridPoint {
  readonly grid: number;
}

const ROOT_MARGINS: GridViewportMargins = Object.freeze({ top: 0, bottom: 0, left: 0, right: 0 });
const RESOLVED_LAYOUTS = new WeakMap<NvimUiSnapshot, readonly ResolvedGridLayout[]>();

/** Resolves multigrid anchors into root-grid coordinates and returns back-to-front draw order. */
export function resolveGridLayouts(snapshot: NvimUiSnapshot): readonly ResolvedGridLayout[] {
  const cached = RESOLVED_LAYOUTS.get(snapshot);
  if (cached !== undefined) {
    return cached;
  }
  const resolved = new Map<number, ResolvedGridLayout>();
  const resolving = new Set<number>();
  const root = snapshot.grids.get(PRIMARY_GRID_ID);
  if (root !== undefined) {
    resolved.set(PRIMARY_GRID_ID, {
      grid: PRIMARY_GRID_ID,
      kind: "root",
      row: 0,
      column: 0,
      width: root.width,
      height: root.height,
      zIndex: -1,
      margins: ROOT_MARGINS,
    });
  }

  const resolve = (gridId: number): ResolvedGridLayout | null => {
    const prior = resolved.get(gridId);
    if (prior !== undefined) {
      return prior;
    }
    if (resolving.has(gridId)) {
      return null;
    }
    const grid = snapshot.grids.get(gridId);
    const placement = snapshot.placements.get(gridId);
    if (grid === undefined || placement === undefined || placement.hidden || placement.kind === "external") {
      return null;
    }

    resolving.add(gridId);
    let row: number;
    let column: number;
    let zIndex: number;
    if (placement.kind === "window") {
      row = placement.row;
      column = placement.column;
      zIndex = 0;
    } else if (placement.kind === "message") {
      row = placement.row;
      column = 0;
      zIndex = 200;
    } else {
      const anchor = resolve(placement.anchorGrid);
      if (anchor === null) {
        resolving.delete(gridId);
        return null;
      }
      row = anchor.row + placement.anchorRow - (placement.anchor.startsWith("S") ? grid.height : 0);
      column =
        anchor.column + placement.anchorColumn - (placement.anchor.endsWith("E") ? grid.width : 0);
      zIndex = placement.zIndex;
    }
    const layout: ResolvedGridLayout = {
      grid: gridId,
      kind: placement.kind,
      row,
      column,
      width: grid.width,
      height: grid.height,
      zIndex,
      margins: placement.margins,
    };
    resolving.delete(gridId);
    resolved.set(gridId, layout);
    return layout;
  };

  for (const gridId of snapshot.placements.keys()) {
    resolve(gridId);
  }

  const layouts = [...resolved.values()].sort(
    (left, right) =>
      left.zIndex - right.zIndex ||
      (left.kind === "root" ? -1 : 0) - (right.kind === "root" ? -1 : 0) ||
      left.grid - right.grid,
  );
  RESOLVED_LAYOUTS.set(snapshot, layouts);
  return layouts;
}

export function screenGridPoint(
  layouts: readonly ResolvedGridLayout[],
  grid: number,
  row: number,
  column: number,
): ScreenGridPoint | null {
  const layout = layouts.find((candidate) => candidate.grid === grid);
  return layout === undefined ? null : { row: layout.row + row, column: layout.column + column };
}

/** Maps a root-grid cell to the topmost visible multigrid and its local coordinates. */
export function gridPointFromScreen(
  layouts: readonly ResolvedGridLayout[],
  row: number,
  column: number,
): HitGridPoint | null {
  for (let index = layouts.length - 1; index >= 0; index -= 1) {
    const layout = layouts[index];
    if (
      layout !== undefined &&
      row >= layout.row &&
      row < layout.row + layout.height &&
      column >= layout.column &&
      column < layout.column + layout.width
    ) {
      return {
        grid: layout.grid,
        row: Math.floor(row - layout.row),
        column: Math.floor(column - layout.column),
      };
    }
  }
  return null;
}

/** Produces a screen-reader representation using the same back-to-front grid composition. */
export function composedGridText(
  snapshot: NvimUiSnapshot,
  layouts: readonly ResolvedGridLayout[] = resolveGridLayouts(snapshot),
): string {
  const root = snapshot.grids.get(PRIMARY_GRID_ID);
  if (root === undefined) {
    return "";
  }
  const cells = Array.from({ length: root.height }, (_, row) =>
    Array.from({ length: root.width }, (_, column) => root.rows[row]?.cells[column]?.text ?? " "),
  );
  for (const layout of layouts) {
    if (layout.grid === PRIMARY_GRID_ID) {
      continue;
    }
    const grid = snapshot.grids.get(layout.grid);
    if (grid === undefined) {
      continue;
    }
    const top = Math.round(layout.row);
    const left = Math.round(layout.column);
    for (let row = 0; row < grid.height; row += 1) {
      const destination = cells[top + row];
      const source = grid.rows[row];
      if (destination === undefined || source === undefined) {
        continue;
      }
      for (let column = 0; column < grid.width; column += 1) {
        const destinationColumn = left + column;
        const cell = source.cells[column];
        if (destinationColumn >= 0 && destinationColumn < root.width && cell !== undefined) {
          destination[destinationColumn] = cell.text;
        }
      }
    }
  }
  return cells.map((row) => row.join("")).join("\n");
}
