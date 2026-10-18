import { describe, expect, it } from "vitest";

import { NvimGridState } from "./grid";
import { blendRgb, clampGridDimensions, colorToCss, redrawRenderDamage } from "./renderer";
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
      readonly font: string;
      readonly text: string;
      readonly x: number;
      readonly y: number;
    }
  | {
      readonly kind: "stroke";
      readonly strokeStyle: string;
    };

function recordingCanvas(operations: DrawOperation[]): HTMLCanvasElement {
  let translation = { x: 0, y: 0 };
  const translations: Array<{ x: number; y: number }> = [];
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
      operations.push({
        kind: "fillRect",
        fillStyle: String(context.fillStyle),
        x: x + translation.x,
        y: y + translation.y,
        width,
        height,
      });
    },
    fillText(text: string, x: number, y: number): void {
      operations.push({
        kind: "fillText",
        fillStyle: String(context.fillStyle),
        font: context.font,
        text,
        x: x + translation.x,
        y: y + translation.y,
      });
    },
    lineTo(): void {},
    measureText(): TextMetrics {
      return { width: 10 } as TextMetrics;
    },
    moveTo(): void {},
    rect(): void {},
    restore(): void {
      translation = translations.pop() ?? { x: 0, y: 0 };
    },
    save(): void {
      translations.push({ ...translation });
    },
    setLineDash(): void {},
    setTransform(): void {
      translation = { x: 0, y: 0 };
    },
    stroke(): void {
      operations.push({ kind: "stroke", strokeStyle: context.strokeStyle });
    },
    translate(x: number, y: number): void {
      translation = { x: translation.x + x, y: translation.y + y };
    },
  };
  const canvas = {
    dataset: {},
    height: 0,
    width: 0,
    getContext: () => context,
  } as unknown as HTMLCanvasElement;

  return canvas;
}

describe("device-pixel grid sizing", () => {
  it.each([0.5, 0.67, 0.8, 1.1, 1.375, 1.75, 2])("keeps cell and row strides integral at ratio %s", (ratio) => {
    const canvas = recordingCanvas([]);
    const renderer = new CanvasGridRenderer(canvas);
    renderer.updateViewport(800, 600, ratio);
    expect(renderer.metrics.pixelRatio).toBe(ratio);
    for (const value of [renderer.metrics.cellWidth, renderer.metrics.lineHeight]) {
      expect(value * ratio).toBeCloseTo(Math.round(value * ratio), 10);
    }
    expect(canvas.width).toBe(Math.round(800 * ratio));
    expect(canvas.height).toBe(Math.round(600 * ratio));
  });

  it("does not add a backing pixel for floating-point zoom noise", () => {
    const canvas = recordingCanvas([]);
    const renderer = new CanvasGridRenderer(canvas);
    renderer.updateViewport(1163.6363525390625, 654.5454406738281, 1.100000023841858);
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(720);
  });

  it.each([0, -1, NaN, Infinity])("rejects invalid pixel ratio %s", (ratio) => {
    const renderer = new CanvasGridRenderer(recordingCanvas([]));
    renderer.updateViewport(800, 600, ratio);
    expect(renderer.metrics.pixelRatio).toBe(1);
  });
});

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

  it("tracks copied scroll cells and independent status damage", () => {
    expect(
      redrawRenderDamage([
        ["grid_scroll", [1, 1, 4, 0, 5, 1, 0]],
        ["grid_line", [1, 4, 0, [["S", 0, 5]], false]],
        ["grid_line", [2, 0, 0, [["ignored", 0]], false]],
        ["flush", []],
      ]),
    ).toEqual({
      forceFullRender: false,
      regions: [
        { top: 1, bottom: 4, left: 0, right: 5 },
        { top: 4, bottom: 5, left: 0, right: 5 },
      ],
    });
  });

  it("forces a full render for global colors, highlights, and primary-grid lifecycle events", () => {
    for (const event of [
      ["default_colors_set", [0xffffff, 0, 0xffffff, 0, 0]],
      ["hl_attr_define", [4, { foreground: 0xff0000 }, {}, []]],
      ["grid_resize", [1, 80, 24]],
      ["grid_clear", [1]],
      ["grid_destroy", [1]],
    ]) {
      expect(redrawRenderDamage([event, ["flush", []]]).forceFullRender).toBe(true);
    }
    expect(redrawRenderDamage([["grid_clear", [2]], ["flush", []]]).forceFullRender).toBe(false);
  });

  it("batches compatible cell backgrounds before drawing wide glyphs", () => {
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

    const backgroundIndex = operations.findIndex(
      (operation) => operation.kind === "fillRect" && operation.width === 30.5,
    );
    const wideGlyphIndex = operations.findIndex(
      (operation) => operation.kind === "fillText" && operation.text === "界",
    );
    expect(backgroundIndex).toBeGreaterThanOrEqual(0);
    expect(backgroundIndex).toBeLessThan(wideGlyphIndex);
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

  it("composes placed multigrid windows and positions their cursor in root coordinates", () => {
    const { cursorOperations, operations, renderer } = recordingRenderer(true);
    const state = gridState([
      ["default_colors_set", [0xffffff, 0, 0xffffff, 0, 0]],
      ["grid_resize", [1, 10, 5], [2, 3, 2]],
      ["grid_line", [2, 0, 0, [["A", 0], ["B", 0], ["C", 0]], false]],
      ["win_pos", [2, 1000, 1, 2, 3, 2]],
      ["grid_cursor_goto", [2, 0, 1]],
      ["flush", []],
    ]);
    renderer.updateViewport(100, 100, 1);
    operations.length = 0;
    cursorOperations.length = 0;

    renderer.render(state);

    expect(
      operations
        .filter((operation) => operation.kind === "fillText")
        .map((operation) =>
          operation.kind === "fillText"
            ? { text: operation.text, x: operation.x, y: operation.y }
            : null,
        ),
    ).toEqual([
      { text: "A", x: 20, y: 23 },
      { text: "B", x: 30, y: 23 },
      { text: "C", x: 40, y: 23 },
    ]);
    expect(cursorOperations.find((operation) => operation.kind === "fillRect")).toMatchObject({
      kind: "fillRect",
      x: 30,
      y: 20,
    });
  });

  it("draws synchronized historical rows from one shared fractional pixel offset", () => {
    const { operations, renderer } = recordingRenderer(true);
    const state = gridState([
      ["default_colors_set", [0xffffff, 0, 0xffffff, 0, 0]],
      ["grid_resize", [1, 10, 3], [2, 1, 3]],
      ["grid_line", [2, 0, 0, [["B"]], false], [2, 1, 0, [["C"]], false], [2, 2, 0, [["D"]], false]],
      ["win_pos", [2, 1000, 0, 2, 1, 3]],
      ["flush", []],
    ]);
    renderer.updateViewport(100, 60, 1);
    renderer.setProfiling(true);
    operations.length = 0;

    renderer.render(
      state,
      null,
      new Map([
        [
          2,
          {
            position: -0.5,
            rows: ["A", "B", "C", "D"].map((text) => ({
              cells: [{ text, highlightId: 0, continuation: false }],
              wrap: false,
            })),
          },
        ],
      ]),
    );

    expect(
      operations
        .filter((operation) => operation.kind === "fillText")
        .slice(-4)
        .map((operation) =>
          operation.kind === "fillText"
            ? { text: operation.text, x: operation.x, y: operation.y }
            : null,
        ),
    ).toEqual([
      { text: "A", x: 20, y: -7 },
      { text: "B", x: 20, y: 13 },
      { text: "C", x: 20, y: 33 },
      { text: "D", x: 20, y: 53 },
    ]);
    expect(renderer.frameStats).toMatchObject({
      animatedBackgroundCells: 4,
      animatedCacheBuilds: 0,
      animatedCacheHits: 0,
      animatedContentCells: 4,
      animatedGrids: 1,
      authoritativeBackgroundCells: 27,
      authoritativeContentCells: 27,
      backgroundFills: 10,
      fullRender: true,
      glyphs: 4,
      grids: 2,
      drawStyleCacheHits: 61,
      highlightLookups: 1,
    });
  });

  it("prepares each palette highlight once across backgrounds, glyphs, and frames", () => {
    const { operations, renderer } = recordingRenderer(true);
    const state = gridState([
      ["default_colors_set", [0xffffff, 0x102030, 0xffffff, 0, 0]],
      ["hl_attr_define", [1, { foreground: 0xaabbcc, background: 0x304050, bold: true, italic: true, blend: 50 }, {}, []]],
      ["grid_resize", [1, 5, 2]],
      ["grid_line", [1, 0, 0, [["a", 0, 5]], false], [1, 1, 0, [["b", 1, 5]], false]],
      ["flush", []],
    ]);
    renderer.updateViewport(50, 40, 1);
    renderer.setProfiling(true);
    operations.length = 0;

    renderer.render(state);
    expect(renderer.frameStats).toMatchObject({ highlightLookups: 2, drawStyleCacheHits: 18 });
    expect(operations.find((operation) => operation.kind === "fillText" && operation.text === "b")).toMatchObject({
      fillStyle: "#aabbcc",
      font: expect.stringMatching(/^italic 700 14px /),
    });
    expect(operations.find((operation) => operation.kind === "fillRect" && operation.y === 20)).toMatchObject({
      fillStyle: "#203040",
    });
    const original = [...operations];
    operations.length = 0;

    renderer.render(state);
    expect(renderer.frameStats).toMatchObject({ highlightLookups: 0, drawStyleCacheHits: 20 });
    expect(operations).toEqual(original);
  });

  it("invalidates prepared styles on highlight redefinition and default-color changes", () => {
    const { operations, renderer } = recordingRenderer(true);
    const state = gridState([
      ["default_colors_set", [0xffffff, 0x102030, 0xffffff, 0, 0]],
      ["hl_attr_define", [1, { background: 0x304050, blend: 50 }, {}, []]],
      ["grid_resize", [1, 1, 1]],
      ["grid_line", [1, 0, 0, [["a", 1]], false]],
      ["flush", []],
    ]);
    renderer.updateViewport(10, 20, 1);
    renderer.setProfiling(true);
    renderer.render(state);

    state.applyRedraw([
      ["hl_attr_define", [1, { foreground: 0xaabbcc, background: 0x506070, blend: 50, bold: true }, {}, []]],
      ["flush", []],
    ]);
    operations.length = 0;
    renderer.render(state);
    expect(renderer.frameStats.highlightLookups).toBe(1);
    expect(operations.find((operation) => operation.kind === "fillText")).toMatchObject({
      fillStyle: "#aabbcc",
      font: expect.stringMatching(/^normal 700 14px /),
    });
    expect(operations.findLast((operation) => operation.kind === "fillRect")).toMatchObject({ fillStyle: "#304050" });

    state.applyRedraw([
      ["default_colors_set", [0xaaffaa, 0x304050, 0xffffff, 0, 0]],
      ["hl_attr_define", [1, { background: 0x506070, blend: 50 }, {}, []]],
      ["flush", []],
    ]);
    operations.length = 0;
    renderer.render(state);
    expect(renderer.frameStats.highlightLookups).toBe(1);
    expect(operations.find((operation) => operation.kind === "fillText")).toMatchObject({ fillStyle: "#aaffaa" });
    expect(operations.findLast((operation) => operation.kind === "fillRect")).toMatchObject({ fillStyle: "#405060" });
  });

  it("does not reuse prepared highlights between grid states with equal palette revisions", () => {
    const { operations, renderer } = recordingRenderer(true);
    const createState = (foreground: number): NvimGridState => gridState([
      ["hl_attr_define", [1, { foreground }, {}, []]],
      ["grid_resize", [1, 1, 1]],
      ["grid_line", [1, 0, 0, [["a", 1]], false]],
      ["flush", []],
    ]);
    const first = createState(0xff0000);
    const second = createState(0x00ff00);
    expect(first.paletteRevision).toBe(second.paletteRevision);
    renderer.updateViewport(10, 20, 1);
    renderer.setProfiling(true);
    renderer.render(first);
    operations.length = 0;
    renderer.render(second);
    expect(renderer.frameStats.highlightLookups).toBe(1);
    expect(operations.find((operation) => operation.kind === "fillText")).toMatchObject({ fillStyle: "#00ff00" });
  });

  it("keeps decorations on blank cells and refreshes their cached special color", () => {
    const { operations, renderer } = recordingRenderer(true);
    const state = gridState([
      ["hl_attr_define", [1, { foreground: 0xaabbcc, special: 0xff0000, underline: true, strikethrough: true }, {}, []]],
      ["grid_resize", [1, 1, 1]],
      ["grid_line", [1, 0, 0, [[" ", 1]], false]],
      ["flush", []],
    ]);
    renderer.updateViewport(10, 20, 1);
    renderer.setProfiling(true);
    renderer.render(state);
    expect(renderer.frameStats.decorations).toBe(1);
    expect(operations.filter((operation) => operation.kind === "stroke")).toEqual([
      { kind: "stroke", strokeStyle: "#ff0000" },
      { kind: "stroke", strokeStyle: "#ff0000" },
    ]);
    expect(operations.filter((operation) => operation.kind === "fillText")).toEqual([]);

    state.applyRedraw([
      ["hl_attr_define", [1, { special: 0x00ff00, undercurl: true }, {}, []]],
      ["flush", []],
    ]);
    operations.length = 0;
    renderer.render(state);
    expect(operations.filter((operation) => operation.kind === "stroke")).toEqual([
      { kind: "stroke", strokeStyle: "#00ff00" },
    ]);

    state.applyRedraw([["hl_attr_define", [1, {}, {}, []]], ["flush", []]]);
    operations.length = 0;
    renderer.render(state);
    expect(renderer.frameStats.decorations).toBe(0);
    expect(operations.filter((operation) => operation.kind === "stroke")).toEqual([]);
  });

  it("repaints only damaged primary-grid cells after the initial frame", () => {
    const { operations, renderer } = recordingRenderer(true);
    const state = gridState([
      ["default_colors_set", [0xffffff, 0, 0xffffff, 0, 0]],
      ["grid_resize", [1, 5, 3]],
      [
        "grid_line",
        [1, 0, 0, [["a", 0, 5]], false],
        [1, 1, 0, [["b", 0, 5]], false],
        [1, 2, 0, [["c", 0, 5]], false],
      ],
      ["flush", []],
    ]);
    renderer.updateViewport(50, 60, 1);
    renderer.render(state);
    state.applyRedraw([
      ["grid_line", [1, 1, 2, [["Z", 0]], false]],
      ["flush", []],
    ]);
    operations.length = 0;

    renderer.render(state, [{ top: 1, bottom: 2, left: 2, right: 3 }]);

    const backgrounds = operations.filter(
      (operation) => operation.kind === "fillRect" && operation.width === 30.5,
    );
    expect(backgrounds).toHaveLength(1);
    expect(backgrounds.every((operation) => operation.kind === "fillRect" && operation.y === 20)).toBe(true);
    expect(operations.filter((operation) => operation.kind === "fillText").map((operation) =>
      operation.kind === "fillText" ? operation.text : "",
    )).toEqual(["b", "Z", "b"]);
  });

  it("merges overlapping damage and paints every background before glyph content", () => {
    const { operations, renderer } = recordingRenderer(true);
    const state = gridState([
      ["default_colors_set", [0xffffff, 0, 0xffffff, 0, 0]],
      ["grid_resize", [1, 5, 1]],
      ["grid_line", [1, 0, 0, [["a", 0], ["b", 0], ["c", 0], ["d", 0], ["e", 0]], false]],
      ["flush", []],
    ]);
    renderer.updateViewport(50, 20, 1);
    renderer.render(state);
    state.applyRedraw([
      ["grid_line", [1, 0, 1, [["X", 0], ["Y", 0]], false]],
      ["flush", []],
    ]);
    operations.length = 0;

    renderer.render(state, [
      { top: 0, bottom: 1, left: 1, right: 2 },
      { top: 0, bottom: 1, left: 2, right: 3 },
    ]);

    const backgrounds = operations.flatMap((operation, index) =>
      operation.kind === "fillRect" && operation.width === 40.5 ? [index] : [],
    );
    const glyphs = operations.flatMap((operation, index) => operation.kind === "fillText" ? [index] : []);
    expect(backgrounds).toHaveLength(1);
    expect(glyphs).toHaveLength(4);
    expect(Math.max(...backgrounds)).toBeLessThan(Math.min(...glyphs));
    expect(operations.filter((operation) => operation.kind === "fillText").map((operation) =>
      operation.kind === "fillText" ? operation.text : "",
    )).toEqual(["a", "X", "Y", "d"]);
  });

  it("repaints fully after default-color and same-backing-size metric changes", () => {
    const { operations, renderer } = recordingRenderer(true);
    const state = gridState([
      ["default_colors_set", [0xffffff, 0, 0xffffff, 0, 0]],
      ["grid_resize", [1, 5, 1]],
      ["grid_line", [1, 0, 0, [["a", 0, 5]], false]],
      ["flush", []],
    ]);
    renderer.updateViewport(49.1, 20, 1);
    renderer.render(state);

    state.applyRedraw([
      ["default_colors_set", [0xeeeeee, 0x111111, 0xeeeeee, 0, 0]],
      ["flush", []],
    ]);
    operations.length = 0;
    renderer.render(state, []);
    expect(operations.filter((operation) => operation.kind === "fillText")).toHaveLength(5);

    operations.length = 0;
    renderer.updateViewport(49.9, 20, 1);
    renderer.render(state, []);
    expect(operations.filter((operation) => operation.kind === "fillText")).toHaveLength(5);
  });

  it("updates only the separate cursor layer when there is no grid damage", () => {
    const { cursorOperations, operations, renderer } = recordingRenderer(true);
    const state = gridState([
      ["default_colors_set", [0xffffff, 0, 0xffffff, 0, 0]],
      ["grid_resize", [1, 2, 1]],
      ["grid_line", [1, 0, 0, [["A", 0], ["B", 0]], false]],
      ["grid_cursor_goto", [1, 0, 0]],
      ["flush", []],
    ]);
    renderer.updateViewport(20, 20, 1);
    renderer.render(state);
    state.applyRedraw([["grid_cursor_goto", [1, 0, 1]], ["flush", []]]);
    operations.length = 0;
    cursorOperations.length = 0;

    renderer.render(state, []);

    expect(operations).toEqual([]);
    expect(cursorOperations.filter((operation) => operation.kind === "fillRect")).toHaveLength(1);
  });
});
