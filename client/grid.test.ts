import { describe, expect, it } from "vitest";

import { FlushedRedrawBatcher, NvimGridState, PRIMARY_GRID_ID } from "./grid";

describe("FlushedRedrawBatcher", () => {
  it("holds split notifications and post-flush tails until their own flush", () => {
    const batcher = new FlushedRedrawBatcher();

    expect(batcher.push([["grid_resize", [1, 5, 2]]])).toEqual([]);
    expect(
      batcher.push([
        ["grid_line", [1, 0, 0, [["a"]], false], [1, 1, 0, [["b"]], false]],
        ["flush", []],
        ["grid_scroll", [1, 0, 2, 0, 5, 1, 0]],
      ]),
    ).toEqual([
      [
        ["grid_resize", [1, 5, 2]],
        ["grid_line", [1, 0, 0, [["a"]], false]],
        ["grid_line", [1, 1, 0, [["b"]], false]],
        ["flush", []],
      ],
    ]);
    expect(batcher.push([["flush", []], ["flush", []]])).toEqual([
      [
        ["grid_scroll", [1, 0, 2, 0, 5, 1, 0]],
        ["flush", []],
      ],
      [["flush", []]],
    ]);
  });

  it("drops an unfinished redraw when reset", () => {
    const batcher = new FlushedRedrawBatcher();
    batcher.push([["grid_clear", [1]]]);
    batcher.reset();
    expect(batcher.push([["flush", []]])).toEqual([[["flush", []]]]);
  });
});

describe("NvimGridState", () => {
  it("reuses immutable snapshots until the next redraw mutation", () => {
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [PRIMARY_GRID_ID, 2, 1]],
      ["grid_line", [PRIMARY_GRID_ID, 0, 0, [["A"], ["B"]], false]],
      ["flush", []],
    ]);

    const first = state.snapshot();
    expect(state.snapshot()).toBe(first);
    state.applyRedraw([
      ["grid_line", [PRIMARY_GRID_ID, 0, 1, [["C"]], false]],
      ["flush", []],
    ]);

    const second = state.snapshot();
    expect(second).not.toBe(first);
    expect(second.primaryText).toBe("AC");
    expect(first.primaryText).toBe("AB");
    expect(state.snapshot()).toBe(second);
  });

  it("shares unchanged grids and rows across cursor, palette, and other-grid redraws", () => {
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 3, 2], [2, 3, 2]],
      ["grid_line", [1, 0, 0, [["A", 1, 3]], false], [2, 0, 0, [["B", 2, 3]], false]],
      ["flush", []],
    ]);
    const first = state.snapshot();
    expect(state.getGrid(1)).toBe(first.primaryGrid);

    state.applyRedraw([
      ["grid_cursor_goto", [1, 1, 2]],
      ["hl_attr_define", [1, { foreground: 0xff0000 }, {}, []]],
      ["flush", []],
    ]);
    const cursorOnly = state.snapshot();
    expect(cursorOnly).not.toBe(first);
    expect(cursorOnly.primaryGrid).toBe(first.primaryGrid);
    expect(cursorOnly.grids.get(2)).toBe(first.grids.get(2));
    expect(cursorOnly.highlights.get(1)?.rgb.foreground).toBe(0xff0000);

    state.applyRedraw([
      ["grid_line", [2, 0, 1, [["C", 2]], false]],
      ["flush", []],
    ]);
    const edited = state.snapshot();
    expect(edited.primaryGrid).toBe(first.primaryGrid);
    expect(edited.grids.get(2)).not.toBe(first.grids.get(2));
    expect(edited.grids.get(2)?.rows[1]).toBe(first.grids.get(2)?.rows[1]);
    expect(first.grids.get(2)?.text).toBe("BBB\n   ");
    expect(edited.grids.get(2)?.text).toBe("BCB\n   ");
  });

  it("replaces only changed row snapshots, including highlight and wrap changes", () => {
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 3, 3]],
      ["grid_line", [1, 1, 0, [["A", 1, 3]], false]],
      ["flush", []],
    ]);
    const first = state.primaryGrid;

    state.applyRedraw([["grid_line", [1, 1, 1, [["B", 2]], true]], ["flush", []]]);
    const edited = state.primaryGrid;
    expect(edited?.rows[0]).toBe(first?.rows[0]);
    expect(edited?.rows[1]).not.toBe(first?.rows[1]);
    expect(edited?.rows[2]).toBe(first?.rows[2]);
    expect(first?.text).toBe("   \nAAA\n   ");
    expect(first?.rows[1]?.wrap).toBe(false);
    expect(edited?.text).toBe("   \nABA\n   ");
    expect(edited?.rows[1]?.wrap).toBe(true);

    state.applyRedraw([["grid_line", [1, 1, 1, [["B", 3]], true]], ["flush", []]]);
    const highlighted = state.primaryGrid;
    expect(highlighted?.rows[1]).not.toBe(edited?.rows[1]);
    expect(highlighted?.rows[1]?.cells[1]?.highlightId).toBe(3);
    expect(edited?.rows[1]?.cells[1]?.highlightId).toBe(2);
    expect(highlighted?.rows[0]).toBe(edited?.rows[0]);

    state.applyRedraw([["grid_line", [1, 1, 0, [], false]], ["flush", []]]);
    const unwrapped = state.primaryGrid;
    expect(unwrapped?.rows[1]).not.toBe(highlighted?.rows[1]);
    expect(unwrapped?.rows[1]?.wrap).toBe(false);
    expect(highlighted?.rows[1]?.wrap).toBe(true);

    state.applyRedraw([["grid_line", [1, 1, 1, [["B", 3]], false]], ["flush", []]]);
    expect(state.primaryGrid).toBe(unwrapped);
  });

  it.each([
    { name: "full-width vertical", region: [1, 1, 4, 0, 5, 1, 0], expected: ["abcde", "klmno", "pqrst", "pqrst", "uvwxy"] },
    { name: "partial-width vertical", region: [1, 1, 4, 1, 4, 1, 0], expected: ["abcde", "flmnj", "kqrso", "pqrst", "uvwxy"] },
    { name: "horizontal", region: [1, 1, 4, 1, 5, 0, -1], expected: ["abcde", "fgghi", "kllmn", "pqqrs", "uvwxy"] },
    { name: "diagonal", region: [1, 1, 4, 1, 5, -1, 1], expected: ["abcde", "fghij", "khijo", "pmnot", "uvwxy"] },
  ])("preserves old snapshots and unaffected row identities during $name scrolling", ({ region, expected }) => {
    const state = new NvimGridState();
    const original = ["abcde", "fghij", "klmno", "pqrst", "uvwxy"];
    state.applyRedraw([
      ["grid_resize", [1, 5, 5]],
      ...original.map((line, row) => ["grid_line", [1, row, 0, [...line].map((text) => [text, row + 1]), row % 2 === 1]]),
      ["flush", []],
    ]);
    const first = state.primaryGrid;

    state.applyRedraw([["grid_scroll", region], ["flush", []]]);
    const scrolled = state.primaryGrid;
    expect(scrolled?.textLines).toEqual(expected);
    expect(first?.textLines).toEqual(original);
    expect(first?.rows.map((row) => row.cells.map((cell) => cell.text).join(""))).toEqual(original);
    expect(first?.rows.map((row) => row.wrap)).toEqual([false, true, false, true, false]);
    expect(scrolled?.rows[0]).toBe(first?.rows[0]);
    expect(scrolled?.rows[4]).toBe(first?.rows[4]);

    state.applyRedraw([["grid_line", [1, 2, 0, [["X", 9, 5]], true]], ["flush", []]]);
    expect(state.primaryGrid?.textLines[2]).toBe("XXXXX");
    expect(scrolled?.textLines).toEqual(expected);
    expect(scrolled?.rows.map((row) => row.cells.map((cell) => cell.text).join(""))).toEqual(expected);
    expect(first?.textLines).toEqual(original);
  });

  it("invalidates cached grids on resize and clear while preserving published rows", () => {
    const state = new NvimGridState();
    state.applyRedraw([["grid_resize", [1, 2, 1]], ["grid_line", [1, 0, 0, [["A", 1, 2]], true]]]);
    const first = state.primaryGrid;
    state.applyRedraw([["grid_resize", [1, 3, 2]]]);
    const resized = state.primaryGrid;
    expect(resized?.textLines).toEqual(["AA ", "   "]);
    expect(first?.textLines).toEqual(["AA"]);

    state.applyRedraw([["grid_clear", [1]]]);
    expect(state.primaryGrid?.textLines).toEqual(["   ", "   "]);
    expect(resized?.textLines).toEqual(["AA ", "   "]);
    expect(resized?.rows[0]?.wrap).toBe(true);
    expect(state.primaryGrid?.rows[0]?.wrap).toBe(false);
    state.applyRedraw([["grid_destroy", [1]], ["grid_resize", [1, 2, 1]]]);
    expect(state.primaryGrid?.text).toBe("  ");
    expect(first?.text).toBe("AA");
  });

  it("applies grouped redraw tuples in order and revises only on flush", () => {
    const state = new NvimGridState();

    expect(
      state.applyRedraw([
        ["grid_resize", [1, 5, 1, "future field"]],
        ["grid_line", [1, 0, 0, [["a", 1], ["b"], [" ", 2, 3]], false, "future field"]],
      ]),
    ).toBeNull();
    expect(state.revision).toBe(0);
    expect(state.primaryText).toBe("ab   ");

    expect(
      state.applyRedraw([
        [
          "grid_line",
          [1, 0, 1, [["x", 3]], false],
          [1, 0, 1, [["y", 4]], false],
        ],
        ["a_future_event", [1, 2, 3]],
        ["flush", []],
      ]),
    ).toBe(1);
    expect(state.revision).toBe(1);
    expect(state.primaryGrid?.rows[0]?.cells[1]).toMatchObject({ text: "y", highlightId: 4 });
  });

  it("stores RGB highlight attributes and resolves reverse colors for a renderer", () => {
    const state = new NvimGridState();

    state.applyRedraw([
      ["default_colors_set", [0x010203, 0x040506, 0x070809, 15, 16, "future"]],
      [
        "hl_attr_define",
        [
          7,
          {
            foreground: 0x111111,
            background: 0x222222,
            special: 0x333333,
            reverse: true,
            bold: true,
            italic: true,
            underline: true,
            undercurl: true,
            underdouble: true,
            underdotted: true,
            underdashed: true,
            strikethrough: true,
            blend: 64,
            url: "https://neovim.io/",
          },
          { foreground: 1 },
          [{ kind: "ui", ui_name: "Normal" }],
          "future",
        ],
      ],
    ]);

    expect(state.defaultColors).toEqual({
      foreground: 0x010203,
      background: 0x040506,
      special: 0x070809,
      ctermForeground: 15,
      ctermBackground: 16,
    });
    expect(state.getHighlight(7)).toEqual({
      id: 7,
      rgb: {
        foreground: 0x111111,
        background: 0x222222,
        special: 0x333333,
        reverse: true,
        bold: true,
        italic: true,
        underline: true,
        undercurl: true,
        underdouble: true,
        underdotted: true,
        underdashed: true,
        strikethrough: true,
        blend: 64,
        url: "https://neovim.io/",
      },
      info: [{ kind: "ui", ui_name: "Normal" }],
    });
    expect(state.resolveHighlight(7)).toEqual({
      foreground: 0x222222,
      background: 0x111111,
      special: 0x333333,
      reverse: true,
      bold: true,
      italic: true,
      underline: true,
      undercurl: true,
      underdouble: true,
      underdotted: true,
      underdashed: true,
      strikethrough: true,
      blend: 64,
      url: "https://neovim.io/",
    });
    expect(state.resolveHighlight(0)).toMatchObject({
      foreground: 0x010203,
      background: 0x040506,
      special: 0x070809,
    });
  });

  it("caches resolved highlights and invalidates only when color inputs change", () => {
    const state = new NvimGridState();
    state.applyRedraw([
      ["default_colors_set", [0xffffff, 0x010203, 0xffffff, 0, 0]],
      ["hl_attr_define", [7, { foreground: 0x112233 }, {}, []]],
      ["flush", []],
    ]);

    const first = state.resolveHighlight(7);
    expect(state.resolveHighlight(7)).toBe(first);

    state.applyRedraw([
      ["hl_attr_define", [7, { foreground: 0x445566 }, {}, []]],
      ["flush", []],
    ]);
    const redefined = state.resolveHighlight(7);
    expect(redefined).not.toBe(first);
    expect(redefined.foreground).toBe(0x445566);
    expect(state.resolveHighlight(7)).toBe(redefined);

    state.applyRedraw([
      ["default_colors_set", [0xffffff, 0x778899, 0xffffff, 0, 0]],
      ["flush", []],
    ]);
    const recolored = state.resolveHighlight(7);
    expect(recolored).not.toBe(redefined);
    expect(recolored.background).toBe(0x778899);
  });

  it("expands repeats, inherits highlights, and preserves wide-character continuation cells", () => {
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [PRIMARY_GRID_ID, 8, 1]],
      ["grid_line", [PRIMARY_GRID_ID, 0, 0, [["界", 7], [""], ["x"], [".", 8, 3]], true]],
      ["flush", []],
    ]);

    const row = state.primaryGrid?.rows[0];
    expect(row?.wrap).toBe(true);
    expect(row?.cells).toEqual([
      { text: "界", highlightId: 7, continuation: false },
      { text: "", highlightId: 7, continuation: true },
      { text: "x", highlightId: 7, continuation: false },
      { text: ".", highlightId: 8, continuation: false },
      { text: ".", highlightId: 8, continuation: false },
      { text: ".", highlightId: 8, continuation: false },
      { text: " ", highlightId: 0, continuation: false },
      { text: " ", highlightId: 0, continuation: false },
    ]);
    expect(state.primaryText).toBe("界x...  ");
  });

  it("preserves untouched cells, clips updates, and creates stable snapshots", () => {
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 5, 1]],
      ["grid_line", [1, 0, 0, [["a", 2, 5]], false]],
      ["flush", []],
    ]);
    const before = state.snapshot();

    state.applyRedraw([
      ["grid_line", [1, 0, 2, [["b", 3], ["c", 4, 20]], false]],
      ["flush", []],
    ]);

    expect(before.primaryText).toBe("aaaaa");
    expect(before.revision).toBe(1);
    expect(state.primaryText).toBe("aabcc");
    expect(state.primaryGrid?.rows[0]?.cells.map((cell) => cell.highlightId)).toEqual([2, 2, 3, 4, 4]);
  });

  it("preserves the intersection on resize and clears or destroys grids", () => {
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 3, 2]],
      ["grid_line", [1, 0, 0, [["a", 1, 3]], true]],
      ["grid_line", [1, 1, 0, [["b", 2, 3]], false]],
      ["grid_cursor_goto", [1, 1, 2]],
      ["grid_resize", [1, 4, 3]],
    ]);

    expect(state.primaryGrid).toMatchObject({ width: 4, height: 3 });
    expect(state.primaryGrid?.textLines).toEqual(["aaa ", "bbb ", "    "]);
    expect(state.primaryGrid?.rows[0]?.wrap).toBe(true);

    state.applyRedraw([["grid_clear", [1, "future"]]]);
    expect(state.primaryGrid?.textLines).toEqual(["    ", "    ", "    "]);
    expect(state.primaryGrid?.rows.every((row) => !row.wrap)).toBe(true);

    state.applyRedraw([["grid_destroy", [1, "future"]]]);
    expect(state.primaryGrid).toBeNull();
    expect(state.primaryText).toBe("");
    expect(state.cursor).toBeNull();
  });

  it("scrolls partial end-exclusive regions from an overlap-safe snapshot", () => {
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 5, 5]],
      [
        "grid_line",
        [1, 0, 0, [["A", 1, 5]], false],
        [1, 1, 0, [["B", 2, 5]], false],
        [1, 2, 0, [["C", 3, 5]], false],
        [1, 3, 0, [["D", 4, 5]], false],
        [1, 4, 0, [["E", 5, 5]], false],
      ],
      ["grid_scroll", [1, 1, 4, 1, 4, 1, 0, "future"]],
    ]);

    expect(state.primaryGrid?.textLines).toEqual(["AAAAA", "BCCCB", "CDDDC", "DDDDD", "EEEEE"]);
    expect(state.primaryGrid?.rows[1]?.cells.map((cell) => cell.highlightId)).toEqual([2, 3, 3, 3, 2]);
  });

  it("handles negative vertical and horizontal scroll deltas without self-overwriting", () => {
    const vertical = new NvimGridState();
    vertical.applyRedraw([
      ["grid_resize", [1, 1, 5]],
      [
        "grid_line",
        [1, 0, 0, [["A", 1]], false],
        [1, 1, 0, [["B", 2]], true],
        [1, 2, 0, [["C", 3]], false],
        [1, 3, 0, [["D", 4]], true],
        [1, 4, 0, [["E", 5]], false],
      ],
      ["grid_scroll", [1, 1, 4, 0, 1, -1, 0]],
    ]);
    expect(vertical.primaryGrid?.textLines).toEqual(["A", "B", "B", "C", "E"]);
    expect(vertical.primaryGrid?.rows.map((row) => row.wrap)).toEqual([false, true, true, false, false]);

    const horizontal = new NvimGridState();
    horizontal.applyRedraw([
      ["grid_resize", [1, 5, 1]],
      ["grid_line", [1, 0, 0, [["a", 1], ["b", 2], ["c", 3], ["d", 4], ["e", 5]], false]],
      ["grid_scroll", [1, 0, 1, 1, 5, 0, -1]],
    ]);
    expect(horizontal.primaryText).toBe("abbcd");
    expect(horizontal.primaryGrid?.rows[0]?.cells.map((cell) => cell.highlightId)).toEqual([1, 2, 2, 3, 4]);
  });

  it("tracks cursor modes, input state, title, and bell signals", () => {
    const state = new NvimGridState();
    expect(
      state.applyRedraw([
        [
          "mode_info_set",
          [
            true,
            [
              {
                cursor_shape: "vertical",
                cell_percentage: 25,
                blinkwait: 700,
                blinkon: 400,
                blinkoff: 250,
                attr_id: 9,
                attr_id_lm: 10,
                short_name: "i",
                name: "insert",
              },
              { cursor_shape: "block", short_name: "n", name: "normal" },
            ],
            "future",
          ],
        ],
        ["mode_change", ["insert", 0, "future"]],
        ["grid_cursor_goto", [1, 4, 7, "future"]],
        ["mouse_on", []],
        ["busy_start", []],
        ["set_title", ["browser.nvim", "future"]],
        ["bell", []],
        ["bell", []],
        ["visual_bell", []],
        ["flush", []],
      ]),
    ).toBe(1);

    const snapshot = state.snapshot();
    expect(snapshot.mode).toEqual({
      cursorStyleEnabled: true,
      infos: [
        {
          cursorShape: "vertical",
          cellPercentage: 25,
          blinkWait: 700,
          blinkOn: 400,
          blinkOff: 250,
          attrId: 9,
          attrIdLm: 10,
          shortName: "i",
          name: "insert",
        },
        { cursorShape: "block", shortName: "n", name: "normal" },
      ],
      name: "insert",
      index: 0,
      current: {
        cursorShape: "vertical",
        cellPercentage: 25,
        blinkWait: 700,
        blinkOn: 400,
        blinkOff: 250,
        attrId: 9,
        attrIdLm: 10,
        shortName: "i",
        name: "insert",
      },
    });
    expect(snapshot.cursor).toEqual({ grid: 1, row: 4, column: 7 });
    expect(snapshot.cursorVisible).toBe(false);
    expect(snapshot.mouseEnabled).toBe(true);
    expect(snapshot.busy).toBe(true);
    expect(snapshot.title).toBe("browser.nvim");
    expect(snapshot.bellCount).toBe(2);
    expect(snapshot.visualBellCount).toBe(1);

    state.applyRedraw([
      ["busy_stop", []],
      ["mouse_off", []],
      ["mode_change", ["normal", 1]],
      ["flush", []],
    ]);
    expect(state.cursorVisible).toBe(true);
    expect(state.mouseEnabled).toBe(false);
    expect(state.mode.current?.cursorShape).toBe("block");
  });

  it("counts every flush while ignoring unknown and malformed updates", () => {
    const state = new NvimGridState();

    expect(
      state.applyRedraw([
        null,
        [],
        ["grid_resize", ["bad", 4, 4]],
        ["new_optional_event", [1, 2, 3]],
        ["flush", []],
        ["flush", ["future"]],
      ]),
    ).toBe(2);
    expect(state.revision).toBe(2);
    expect(state.primaryGrid).toBeNull();
  });

  it("tracks multigrid window geometry, viewport metadata, margins, and visibility", () => {
    const state = new NvimGridState();
    const window = { handle: 1000 };

    state.applyRedraw([
      ["grid_resize", [2, 40, 12]],
      ["win_pos", [2, window, 3, 7, 40, 12]],
      ["win_viewport", [2, window, 20, 32, 24, 8, 200, 3]],
      ["win_viewport_margins", [2, window, 1, 2, 3, 4]],
      ["flush", []],
    ]);

    expect(state.snapshot().placements.get(2)).toEqual({
      kind: "window",
      grid: 2,
      window,
      row: 3,
      column: 7,
      width: 40,
      height: 12,
      hidden: false,
      margins: { top: 1, bottom: 2, left: 3, right: 4 },
      viewport: {
        window,
        topline: 20,
        bottomline: 32,
        cursorLine: 24,
        cursorColumn: 8,
        lineCount: 200,
        scrollDelta: 3,
      },
    });

    state.applyRedraw([["win_hide", [2]], ["flush", []]]);
    expect(state.snapshot().placements.get(2)?.hidden).toBe(true);

    state.applyRedraw([["win_pos", [2, window, 4, 8, 40, 12]], ["flush", []]]);
    expect(state.snapshot().placements.get(2)).toMatchObject({
      kind: "window",
      row: 4,
      column: 8,
      hidden: false,
      margins: { top: 1, bottom: 2, left: 3, right: 4 },
      viewport: { topline: 20, scrollDelta: 3 },
    });

    state.applyRedraw([["win_close", [2]], ["flush", []]]);
    expect(state.snapshot().placements.has(2)).toBe(false);
  });

  it("models float, message, and external placements and forgets destroyed grids", () => {
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [3, 20, 5], [4, 80, 3], [5, 10, 2]],
      ["win_float_pos", [3, 1001, "SE", 2, 8.5, 30.25, true, 75]],
      ["msg_set_pos", [4, 21, true, "-"]],
      ["win_external_pos", [5, 1002]],
      ["flush", []],
    ]);

    const placements = state.snapshot().placements;
    expect(placements.get(3)).toMatchObject({
      kind: "float",
      anchor: "SE",
      anchorGrid: 2,
      anchorRow: 8.5,
      anchorColumn: 30.25,
      focusable: true,
      zIndex: 75,
    });
    expect(placements.get(4)).toMatchObject({
      kind: "message",
      row: 21,
      scrolled: true,
      separatorCharacter: "-",
    });
    expect(placements.get(5)).toMatchObject({ kind: "external", window: 1002 });

    state.applyRedraw([["grid_destroy", [3]], ["flush", []]]);
    expect(state.snapshot().placements.has(3)).toBe(false);
  });
});
