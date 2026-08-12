import type { GridRowSnapshot } from "./grid";

interface StoredRow {
  readonly absoluteIndex: number;
  readonly row: GridRowSnapshot;
}

export interface LineHistorySyncResult {
  readonly reset: boolean;
  readonly retainedDelta: number;
}

export interface AnimatedLineView {
  readonly position: number;
  readonly rows: readonly (GridRowSnapshot | null)[];
}

function modulo(value: number, divisor: number): number {
  return ((value % divisor) + divisor) % divisor;
}

function copyRow(row: GridRowSnapshot): GridRowSnapshot {
  return { cells: [...row.cells], wrap: row.wrap };
}

function rowsEqual(left: GridRowSnapshot, right: GridRowSnapshot): boolean {
  if (left.wrap !== right.wrap || left.cells.length !== right.cells.length) {
    return false;
  }
  return left.cells.every((cell, index) => {
    const other = right.cells[index];
    return (
      other !== undefined &&
      cell.text === other.text &&
      cell.highlightId === other.highlightId &&
      cell.continuation === other.continuation
    );
  });
}

/**
 * Bounded per-window row history. Slots are keyed by absolute viewport-line identity so rotating
 * the logical origin never copies retained rows. Current rows overwrite matching historical rows
 * on every flush, which keeps highlights and other decorations synchronized while motion trails.
 */
export class RenderedLineRing {
  private slots: Array<StoredRow | null>;
  private baseIndex = 0;
  private initialized = false;
  private lag: number;

  public constructor(
    private height: number,
    maximumLag: number,
  ) {
    if (!Number.isSafeInteger(height) || height <= 0) {
      throw new Error("Rendered-line history height must be a positive integer");
    }
    if (!Number.isSafeInteger(maximumLag) || maximumLag < 1) {
      throw new Error("Rendered-line history lag must be a positive integer");
    }
    this.lag = maximumLag;
    this.slots = Array.from({ length: this.capacity }, () => null);
  }

  public get viewportHeight(): number {
    return this.height;
  }

  public get capacity(): number {
    return this.height + this.lag * 2;
  }

  public get maximumLag(): number {
    return this.lag;
  }

  public reset(rows: readonly GridRowSnapshot[]): void {
    this.height = rows.length;
    if (this.height <= 0) {
      throw new Error("Rendered-line history cannot reset to an empty viewport");
    }
    this.slots = Array.from({ length: this.capacity }, () => null);
    this.baseIndex = 0;
    this.initialized = true;
    this.storeCurrentRows(rows);
  }

  /** Synchronizes newest rows and retains as much prior history as the bounded ring can address. */
  public sync(
    rows: readonly GridRowSnapshot[],
    scrollDelta: number,
    maximumLag = this.lag,
  ): LineHistorySyncResult {
    if (!Number.isSafeInteger(scrollDelta)) {
      throw new Error("Rendered-line scroll delta must be an integer");
    }
    if (!Number.isSafeInteger(maximumLag) || maximumLag < 1) {
      throw new Error("Rendered-line history lag must be a positive integer");
    }
    if (!this.initialized) {
      this.lag = maximumLag;
      this.reset(rows);
      return { reset: true, retainedDelta: 0 };
    }

    const retainedDelta = Math.max(-maximumLag, Math.min(maximumLag, scrollDelta));
    if (retainedDelta !== scrollDelta) {
      this.lag = maximumLag;
      this.reset(rows);
      return { reset: true, retainedDelta: 0 };
    }
    this.baseIndex += scrollDelta;
    if (rows.length !== this.height || maximumLag !== this.lag) {
      this.resizeStorage(rows.length, maximumLag);
    }
    this.storeCurrentRows(rows);
    return { reset: false, retainedDelta };
  }

  /** Returns a row relative to the newest viewport top, or null when it fell outside history. */
  public row(relativeIndex: number): GridRowSnapshot | null {
    if (!this.initialized || !Number.isSafeInteger(relativeIndex)) {
      return null;
    }
    const absoluteIndex = this.baseIndex + relativeIndex;
    const stored = this.slots[modulo(absoluteIndex, this.capacity)];
    return stored?.absoluteIndex === absoluteIndex ? stored.row : null;
  }

  public visibleRows(position: number): readonly (GridRowSnapshot | null)[] {
    const first = Math.floor(position);
    return Array.from({ length: this.height + 1 }, (_, index) => this.row(first + index));
  }

  private storeCurrentRows(rows: readonly GridRowSnapshot[]): void {
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (row === undefined) {
        continue;
      }
      const absoluteIndex = this.baseIndex + index;
      const slotIndex = modulo(absoluteIndex, this.capacity);
      const prior = this.slots[slotIndex];
      this.slots[modulo(absoluteIndex, this.capacity)] = {
        absoluteIndex,
        row:
          prior?.absoluteIndex === absoluteIndex && rowsEqual(prior.row, row)
            ? prior.row
            : copyRow(row),
      };
    }
  }

  private resizeStorage(height: number, maximumLag: number): void {
    if (height <= 0) {
      throw new Error("Rendered-line history cannot resize to an empty viewport");
    }
    const prior = this.slots;
    this.height = height;
    this.lag = maximumLag;
    this.slots = Array.from({ length: this.capacity }, () => null);
    const minimum = this.baseIndex - this.lag;
    const maximum = this.baseIndex + this.height + this.lag;
    for (const stored of prior) {
      if (
        stored !== null &&
        stored.absoluteIndex >= minimum &&
        stored.absoluteIndex < maximum
      ) {
        this.slots[modulo(stored.absoluteIndex, this.capacity)] = stored;
      }
    }
  }
}
