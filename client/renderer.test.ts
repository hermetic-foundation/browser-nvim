import { describe, expect, it } from "vitest";

import { NvimGridState } from "./grid";
import { blendRgb, clampGridDimensions, colorToCss } from "./renderer";
import { CanvasGridRenderer } from "./renderer";

type DrawOperation =
  | {
      readonly kind: "fillRect";
      readonly fillStyle: string;
      readonly height: number;
      readonly width: number;
      readonly x: number;
      readonly y: number;
    }
  | {
      readonly kind: "fillText";
      readonly fillStyle: string;
      readonly text: string;
      readonly x: number;
      readonly y: number;
    };

function recordingCanvas(operations: DrawOperation[]): HTMLCanvasElement {
  const context = {
    fillStyle: "#000000",
    font: "",
    lineWidth: 1,
    strokeStyle: "#000000",
    textBaseline: "alphabetic",
    beginPath(): void {},
    clearRect(): void {},
    clip(): void {},
    fillRect(x: number, y: number, width: number, height: number): void {
      operations.push({ kind: "fillRect", fillStyle: String(context.fillStyle), x, y, width, height });
    },
    fillText(text: string, x: number, y: number): void {
      operations.push({ kind: "fillText", fillStyle: String(context.fillStyle), text, x, y });
    },
    lineTo(): void {},
    measureText(): TextMetrics {
      return { width: 10 } as TextMetrics;
    },
    moveTo(): void {},
    rect(): void {},
    restore(): void {},
    save(): void {},
    setLineDash(): void {},
    setTransform(): void {},
    stroke(): void {},
  };
  const canvas = {
    height: 0,
    width: 0,
    getContext: () => context,
  } as unknown as HTMLCanvasElement;

  return canvas;
}

function recordingRenderer(separateCursor = false): {
  readonly cursorOperations: DrawOperation[];
  readonly operations: DrawOperation[];
  readonly renderer: CanvasGridRenderer;
} {
  const operations: DrawOperation[] = [];
  const cursorOperations: DrawOperation[] = [];
  const canvas = recordingCanvas(operations);
  const cursorCanvas = separateCursor ? recordingCanvas(cursorOperations) : null;

  return {
    cursorOperations,
    operations,
    renderer: new CanvasGridRenderer(canvas, cursorCanvas),
  };
}

function gridState(events: readonly unknown[]): NvimGridState {
  const state = new NvimGridState();
  expect(state.applyRedraw(events)).not.toBeNull();
  return state;
}

describe("canvas renderer helpers", () => {
  it("formats RGB colors and falls back for unset values", () => {
    expect(colorToCss(0x0a2bff, 0)).toBe("#0a2bff");
    expect(colorToCss(-1, 0x112233)).toBe("#112233");
  });

  it("blends highlights against their background", () => {
    expect(blendRgb(0xff0000, 0x0000ff, 0)).toBe(0xff0000);
    expect(blendRgb(0xff0000, 0x0000ff, 100)).toBe(0x0000ff);
    expect(blendRgb(0xff0000, 0x0000ff, 50)).toBe(0x800080);
  });

  it("bounds measured grid dimensions to protocol limits", () => {
    expect(clampGridDimensions(80.9, 24.8)).toEqual({ columns: 80, rows: 24 });
    expect(clampGridDimensions(1, 1)).toEqual({ columns: 12, rows: 3 });
    expect(clampGridDimensions(5_000, 5_000)).toEqual({ columns: 1_000, rows: 500 });
  });

  it("paints every cell background before drawing wide glyphs", () => {
    const { operations, renderer } = recordingRenderer();
    const state = gridState([
      ["default_colors_set", [0xffffff, 0, 0xffffff, 0, 0]],
      ["grid_resize", [1, 3, 1]],
      ["grid_line", [1, 0, 0, [["界", 0], ["", 0], ["x", 0]], false]],
      ["flush", []],
    ]);
    renderer.updateViewport(30, 20, 1);
    operations.length = 0;

    renderer.render(state);

    const cellBackgroundIndices = operations.flatMap((operation, index) =>
      operation.kind === "fillRect" && operation.width === 10.5 ? [index] : [],
    );
    const wideGlyphIndex = operations.findIndex(
      (operation) => operation.kind === "fillText" && operation.text === "界",
    );
    expect(cellBackgroundIndices).toHaveLength(3);
    expect(Math.max(...cellBackgroundIndices)).toBeLessThan(wideGlyphIndex);
  });

  it("swaps the cell colors for a block cursor with attr_id zero", () => {
    const { operations, renderer } = recordingRenderer();
    const state = gridState([
      ["default_colors_set", [0xddeeff, 0x010203, 0xddeeff, 0, 0]],
      ["hl_attr_define", [1, { foreground: 0x112233, background: 0x445566 }, {}, []]],
      ["grid_resize", [1, 1, 1]],
      ["grid_line", [1, 0, 0, [["A", 1]], false]],
      [
        "mode_info_set",
        [true, [{ name: "normal", cursor_shape: "block", cell_percentage: 0, attr_id: 0 }]],
      ],
      ["mode_change", ["normal", 0]],
      ["grid_cursor_goto", [1, 0, 0]],
      ["flush", []],
    ]);
    renderer.updateViewport(10, 20, 1);
    operations.length = 0;

    renderer.render(state);

    const cursorFill = operations.findLast((operation) => operation.kind === "fillRect");
    const cursorGlyph = operations.findLast((operation) => operation.kind === "fillText");
    expect(cursorFill).toMatchObject({ kind: "fillRect", fillStyle: "#112233" });
    expect(cursorGlyph).toMatchObject({ kind: "fillText", fillStyle: "#445566", text: "A" });
  });

  it("keeps the authoritative cursor on a separate foreground layer", () => {
    const { cursorOperations, operations, renderer } = recordingRenderer(true);
    const state = gridState([
      ["default_colors_set", [0xddeeff, 0x010203, 0xddeeff, 0, 0]],
      ["grid_resize", [1, 1, 1]],
      ["grid_line", [1, 0, 0, [["A", 0]], false]],
      ["grid_cursor_goto", [1, 0, 0]],
      ["flush", []],
    ]);
    renderer.updateViewport(10, 20, 2);
    operations.length = 0;
    cursorOperations.length = 0;

    renderer.render(state);

    expect(operations.filter((operation) => operation.kind === "fillText" && operation.text === "A")).toHaveLength(1);
    expect(cursorOperations.filter((operation) => operation.kind === "fillRect")).toHaveLength(1);
    expect(cursorOperations.filter((operation) => operation.kind === "fillText" && operation.text === "A")).toHaveLength(1);
  });
});
