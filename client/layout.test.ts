import { describe, expect, it } from "vitest";

import { NvimGridState } from "./grid";
import { composedGridText, gridPointFromScreen, resolveGridLayouts, screenGridPoint } from "./layout";

describe("multigrid layout resolution", () => {
  it("reuses resolved geometry for the same immutable UI snapshot", () => {
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 10, 5], [2, 8, 4]],
      ["win_pos", [2, 1000, 1, 1, 8, 4]],
      ["flush", []],
    ]);
    const snapshot = state.snapshot();

    expect(resolveGridLayouts(snapshot)).toBe(resolveGridLayouts(snapshot));
  });

  it("orders normal windows and recursively anchored floats back to front", () => {
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 80, 24], [2, 40, 20], [3, 10, 4], [4, 5, 2]],
      ["win_pos", [2, 1000, 2, 7, 40, 20]],
      ["win_float_pos", [3, 1001, "SE", 2, 8.5, 20.25, true, 60]],
      ["win_float_pos", [4, 1002, "NW", 3, 1, 2, false, 80]],
      ["win_viewport_margins", [2, 1000, 1, 2, 0, 1]],
      ["flush", []],
    ]);

    const layouts = resolveGridLayouts(state.snapshot());
    expect(layouts.map(({ grid, kind, zIndex }) => ({ grid, kind, zIndex }))).toEqual([
      { grid: 1, kind: "root", zIndex: -1 },
      { grid: 2, kind: "window", zIndex: 0 },
      { grid: 3, kind: "float", zIndex: 60 },
      { grid: 4, kind: "float", zIndex: 80 },
    ]);
    expect(layouts.find((layout) => layout.grid === 2)).toMatchObject({
      row: 2,
      column: 7,
      margins: { top: 1, bottom: 2, left: 0, right: 1 },
    });
    expect(layouts.find((layout) => layout.grid === 3)).toMatchObject({
      row: 6.5,
      column: 17.25,
    });
    expect(layouts.find((layout) => layout.grid === 4)).toMatchObject({
      row: 7.5,
      column: 19.25,
    });
    expect(screenGridPoint(layouts, 4, 1, 3)).toEqual({ row: 8.5, column: 22.25 });
    expect(gridPointFromScreen(layouts, 8, 20)).toEqual({ grid: 4, row: 0, column: 0 });
    expect(gridPointFromScreen(layouts, 3, 8)).toEqual({ grid: 2, row: 1, column: 1 });
    expect(gridPointFromScreen(layouts, 23, 79)).toEqual({ grid: 1, row: 23, column: 79 });
    expect(gridPointFromScreen(layouts, 24, 80)).toBeNull();
  });

  it("excludes hidden, external, orphaned, and cyclicly anchored grids", () => {
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 80, 24], [2, 10, 4], [3, 10, 4], [4, 10, 4], [5, 10, 4]],
      ["win_pos", [2, 1000, 0, 0, 10, 4]],
      ["win_hide", [2]],
      ["win_external_pos", [3, 1001]],
      ["win_float_pos", [4, 1002, "NW", 99, 0, 0, true, 50]],
      ["win_float_pos", [5, 1003, "NW", 5, 0, 0, true, 50]],
      ["flush", []],
    ]);

    expect(resolveGridLayouts(state.snapshot()).map((layout) => layout.grid)).toEqual([1]);
  });

  it("composes visible window text over the root grid for assistive technology", () => {
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 6, 3], [2, 3, 2], [3, 2, 1]],
      ["grid_line", [1, 0, 0, [[".", 0, 6]], false], [1, 1, 0, [[".", 0, 6]], false], [1, 2, 0, [[".", 0, 6]], false]],
      ["grid_line", [2, 0, 0, [["A"], ["B"], ["C"]], false], [2, 1, 0, [["D"], ["E"], ["F"]], false]],
      ["grid_line", [3, 0, 0, [["X"], ["Y"]], false]],
      ["win_pos", [2, 1000, 1, 1, 3, 2]],
      ["win_float_pos", [3, 1001, "NW", 1, 1, 2, true, 50]],
      ["flush", []],
    ]);

    expect(composedGridText(state.snapshot())).toBe("......\n.AXY..\n.DEF..");
  });
});
