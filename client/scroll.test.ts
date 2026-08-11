import { describe, expect, it } from "vitest";

import type { RendererMetrics } from "./renderer";
import {
  advanceCriticalSpring,
  CanvasScrollAnimator,
  RedrawScrollTracker,
  scrollDrawGeometry,
  scrollIncomingDrawGeometry,
  scrollStationaryShadowDrawGeometry,
  type GridScrollRegion,
} from "./scroll";

const METRICS: RendererMetrics = {
  columns: 10,
  rows: 5,
  cellWidth: 7.5,
  lineHeight: 20,
  pixelRatio: 2,
  viewportWidth: 75,
  viewportHeight: 100,
};

const SCROLL: GridScrollRegion = {
  grid: 1,
  top: 1,
  bottom: 4,
  left: 2,
  right: 8,
  rowDelta: 1,
};

describe("redraw scroll tracking", () => {
  it("exposes a scroll only after a later flush", () => {
    const tracker = new RedrawScrollTracker();

    expect(tracker.observe([["grid_scroll", [1, 0, 5, 0, 10, 1, 0]]])).toEqual({
      flushed: false,
      scroll: null,
      damage: [],
      cancelAnimation: false,
    });
    expect(tracker.observe([["grid_line", [1, 4, 0, [["new"]], false]], ["flush", []]])).toEqual({
      flushed: true,
      scroll: { grid: 1, top: 0, bottom: 5, left: 0, right: 10, rowDelta: 1 },
      damage: [],
      cancelAnimation: false,
    });
  });

  it("coalesces compatible grouped scrolls and preserves their sign", () => {
    const tracker = new RedrawScrollTracker();

    expect(
      tracker.observe([
        ["grid_scroll", [1, 0, 8, 0, 10, 1, 0], [1, 0, 8, 0, 10, 2, 0]],
        ["flush", []],
      ]),
    ).toEqual({
      flushed: true,
      scroll: { grid: 1, top: 0, bottom: 8, left: 0, right: 10, rowDelta: 3 },
      damage: [],
      cancelAnimation: false,
    });

    expect(tracker.observe([["grid_scroll", [1, 0, 8, 0, 10, -2, 0]], ["flush", []]])).toMatchObject({
      scroll: { rowDelta: -2 },
      cancelAnimation: false,
    });
  });

  it("cancels for incompatible, horizontal, large, and structural redraws", () => {
    const decisions = [
      [
        ["grid_scroll", [1, 0, 5, 0, 10, 1, 0], [1, 1, 5, 0, 10, 1, 0]],
        ["flush", []],
      ],
      [["grid_scroll", [1, 0, 5, 0, 10, 1, 1]], ["flush", []]],
      [["grid_scroll", [1, 0, 5, 0, 10, 5, 0]], ["flush", []]],
      [["grid_resize", [1, 10, 5]], ["flush", []]],
      [["grid_clear", [1]], ["flush", []]],
      [["grid_destroy", [1]], ["flush", []]],
      [["grid_line", [1, -1, 0, [["changed"]], false]], ["flush", []]],
    ] as const;

    for (const events of decisions) {
      expect(new RedrawScrollTracker().observe(events)).toEqual({
        flushed: true,
        scroll: null,
        damage: [],
        cancelAnimation: true,
      });
    }
  });

  it("reports standalone grid damage without treating cursor redraws as structural changes", () => {
    expect(
      new RedrawScrollTracker().observe([
        ["grid_line", [1, 4, 2, [["x", 7, 3], ["y"]], false]],
        ["grid_cursor_goto", [1, 2, 3]],
        ["flush", []],
      ]),
    ).toEqual({
      flushed: true,
      scroll: null,
      damage: [{ grid: 1, top: 4, bottom: 5, left: 2, right: 6 }],
      cancelAnimation: false,
    });
  });

  it("ignores scrolls and structural events for secondary grids", () => {
    expect(
      new RedrawScrollTracker().observe([
        ["grid_resize", [2, 10, 5]],
        ["grid_scroll", [2, 0, 5, 0, 10, 1, 0]],
        ["flush", []],
      ]),
    ).toEqual({ flushed: true, scroll: null, damage: [], cancelAnimation: false });
  });

  it("does not reuse a cursor from a destroyed primary grid for semantic scrolling", () => {
    const tracker = new RedrawScrollTracker();

    tracker.observe([
      ["grid_cursor_goto", [1, 2, 0]],
      ["grid_destroy", [1]],
      ["flush", []],
    ]);
    tracker.observe([["grid_resize", [1, 10, 6]], ["flush", []]]);

    expect(
      tracker.observe([
        [
          "grid_line",
          [1, 1, 0, [["line 002"]], false],
          [1, 2, 0, [["stale cursor", 0, 10]], false],
          [1, 3, 0, [["line 004"]], false],
          [1, 4, 0, [["line 005"]], false],
        ],
        ["win_viewport", [2, 1000, 1, 5, 3, 0, 200, 1]],
        ["flush", []],
      ]),
    ).toEqual({
      flushed: true,
      scroll: null,
      damage: [],
      cancelAnimation: true,
    });
  });

  it("uses semantic viewport deltas when a configured UI repaints instead of copying rows", () => {
    const tracker = new RedrawScrollTracker();
    tracker.observe([["grid_resize", [1, 10, 6]], ["flush", []]]);

    expect(
      tracker.observe([
        [
          "grid_line",
          [1, 1, 0, [["line 002"]], false],
          [1, 2, 0, [["line 003"]], false],
          [1, 3, 0, [["line 004", 0, 10]], false],
          [1, 4, 0, [["line 005"]], false],
        ],
        ["grid_cursor_goto", [1, 3, 0]],
        ["win_viewport", [2, 1000, 1, 5, 3, 0, 200, 1]],
        ["flush", []],
      ]),
    ).toEqual({
      flushed: true,
      scroll: {
        grid: 1,
        top: 1,
        bottom: 5,
        left: 0,
        right: 10,
        rowDelta: 1,
        cursorDecorationRegions: [{ grid: 1, top: 3, bottom: 4, left: 0, right: 10 }],
      },
      damage: [],
      cancelAnimation: false,
    });

    expect(
      tracker.observe([
        [
          "grid_line",
          [1, 1, 0, [["line 001"]], false],
          [1, 2, 0, [["line 002"]], false],
          [1, 3, 0, [["line 003", 0, 10]], false],
          [1, 4, 0, [["line 004"]], false],
        ],
        ["grid_cursor_goto", [1, 3, 0]],
        ["win_viewport", [2, 1000, 0, 4, 2, 0, 200, -1]],
        ["flush", []],
      ]),
    ).toMatchObject({
      scroll: { grid: 1, top: 1, bottom: 5, rowDelta: -1 },
      cancelAnimation: false,
    });

    expect(
      tracker.observe([
        [
          "grid_line",
          [1, 1, 0, [["line 004"]], false],
          [1, 2, 0, [["line 005"]], false],
          [1, 3, 0, [["old cursor", 0, 10]], false],
          [1, 4, 0, [["line 007"]], false],
        ],
        ["grid_cursor_goto", [1, 1, 0]],
        ["win_viewport", [2, 1000, 3, 7, 5, 0, 200, 2]],
        ["flush", []],
      ]),
    ).toMatchObject({
      scroll: { grid: 1, top: 1, bottom: 5, rowDelta: 2 },
      cancelAnimation: false,
    });
  });

  it("uses API-enriched window geometry when configured damage includes global chrome", () => {
    const tracker = new RedrawScrollTracker();
    tracker.observe([["grid_resize", [1, 80, 24]], ["flush", []]]);

    expect(
      tracker.observe([
        [
          "grid_line",
          [1, 1, 0, [["winbar", 0, 80]], false],
          [1, 2, 0, [["text"]], false],
          [1, 10, 0, [["old cursor", 0, 80]], false],
          [1, 12, 0, [["new cursor", 0, 80]], false],
          [1, 22, 0, [["text"]], false],
          [1, 23, 0, [["status", 0, 80]], false],
        ],
        ["grid_cursor_goto", [1, 12, 0]],
        [
          "win_viewport",
          [2, 1000, 3, 26, 14, 0, 200, 3, "browser.nvim.viewport-geometry", 2, 23, 0, 80, []],
        ],
        ["flush", []],
      ]),
    ).toEqual({
      flushed: true,
      scroll: {
        grid: 1,
        top: 2,
        bottom: 23,
        left: 0,
        right: 80,
        rowDelta: 3,
        cursorDecorationRegions: [{ grid: 1, top: 12, bottom: 13, left: 0, right: 80 }],
      },
      damage: [],
      cancelAnimation: false,
    });
  });

  it("keeps normalized stationary float regions on enriched semantic scrolls", () => {
    const tracker = new RedrawScrollTracker();
    tracker.observe([["grid_resize", [1, 80, 24]], ["flush", []]]);

    expect(
      tracker.observe([
        ["grid_cursor_goto", [1, 12, 0]],
        [
          "win_viewport",
          [
            2,
            1000,
            3,
            26,
            14,
            0,
            200,
            3,
            "browser.nvim.viewport-geometry",
            2,
            23,
            0,
            80,
            [
              [8, 11, 40, 70],
              [3, 5, 0, 80],
              [8, 11, 40, 70],
            ],
          ],
        ],
        ["flush", []],
      ]),
    ).toEqual({
      flushed: true,
      scroll: {
        grid: 1,
        top: 2,
        bottom: 23,
        left: 0,
        right: 80,
        rowDelta: 3,
        stationaryRegions: [
          { grid: 1, top: 3, bottom: 5, left: 0, right: 80 },
          { grid: 1, top: 8, bottom: 11, left: 40, right: 70 },
        ],
      },
      damage: [],
      cancelAnimation: false,
    });
  });

  it("applies stationary float regions to a matching exact grid scroll", () => {
    const tracker = new RedrawScrollTracker();
    tracker.observe([["grid_resize", [1, 80, 24]], ["flush", []]]);

    expect(
      tracker.observe([
        ["grid_scroll", [1, 2, 23, 0, 80, 3, 0]],
        [
          "win_viewport",
          [
            2,
            1000,
            3,
            26,
            14,
            0,
            200,
            3,
            "browser.nvim.viewport-geometry",
            2,
            23,
            0,
            80,
            [[3, 5, 0, 80]],
          ],
        ],
        ["flush", []],
      ]),
    ).toEqual({
      flushed: true,
      scroll: {
        grid: 1,
        top: 2,
        bottom: 23,
        left: 0,
        right: 80,
        rowDelta: 3,
        stationaryRegions: [{ grid: 1, top: 3, bottom: 5, left: 0, right: 80 }],
      },
      damage: [],
      cancelAnimation: false,
    });
  });

  it("rejects malformed stationary float regions on enriched semantic scrolls", () => {
    const invalidRegions = [
      [[1, 3, 0, 10]],
      [[3, 24, 0, 10]],
      [[3, 4, -1, 10]],
      [[3, 4, 0, 81]],
      [[3, 3, 0, 10]],
      [[3, 4, 10, 10]],
      [[3, 4, 0]],
      ["rectangle"],
    ];
    for (const regions of invalidRegions) {
      const tracker = new RedrawScrollTracker();
      tracker.observe([["grid_resize", [1, 80, 24]], ["flush", []]]);
      expect(
        tracker.observe([
          [
            "win_viewport",
            [
              2,
              1000,
              3,
              26,
              14,
              0,
              200,
              3,
              "browser.nvim.viewport-geometry",
              2,
              23,
              0,
              80,
              regions,
            ],
          ],
          ["flush", []],
        ]),
      ).toEqual({ flushed: true, scroll: null, damage: [], cancelAnimation: true });
    }
  });

  it("blocks ambiguous semantic fallback without suppressing an exact grid copy", () => {
    const tracker = new RedrawScrollTracker();
    tracker.observe([["grid_resize", [1, 10, 6]], ["flush", []]]);

    expect(
      tracker.observe([
        [
          "grid_line",
          [1, 1, 0, [["line 002"]], false],
          [1, 2, 0, [["line 003"]], false],
          [1, 3, 0, [["cursor", 0, 10]], false],
          [1, 4, 0, [["line 005"]], false],
        ],
        ["grid_cursor_goto", [1, 3, 0]],
        [
          "win_viewport",
          [2, 1000, 1, 5, 3, 0, 200, 1, "browser.nvim.viewport-geometry-blocked"],
        ],
        ["flush", []],
      ]),
    ).toEqual({ flushed: true, scroll: null, damage: [], cancelAnimation: true });

    expect(
      tracker.observe([
        ["grid_scroll", [1, 1, 5, 0, 10, 1, 0]],
        [
          "win_viewport",
          [2, 1000, 2, 6, 4, 0, 200, 1, "browser.nvim.viewport-geometry-blocked"],
        ],
        ["flush", []],
      ]),
    ).toEqual({
      flushed: true,
      scroll: {
        grid: 1,
        top: 1,
        bottom: 5,
        left: 0,
        right: 10,
        rowDelta: 1,
      },
      damage: [],
      cancelAnimation: false,
    });
  });

  it("uses measured wheel geometry only when Neovim has no semantic viewport result", () => {
    const tracker = new RedrawScrollTracker();
    tracker.observe([["grid_resize", [1, 10, 6]], ["flush", []]]);
    const fallback = [
      1,
      1000,
      2,
      6,
      0,
      0,
      200,
      1,
      "browser.nvim.wheel-viewport-geometry",
      1,
      5,
      0,
      10,
      [],
    ];

    expect(
      tracker.observe([
        ["grid_line", [1, 1, 0, [["changed", 0, 10]], false]],
        ["win_viewport", fallback],
        ["flush", []],
      ]),
    ).toMatchObject({
      scroll: { grid: 1, top: 1, bottom: 5, left: 0, right: 10, rowDelta: 1 },
      cancelAnimation: false,
    });

    expect(
      tracker.observe([
        ["grid_line", [1, 1, 0, [["changed", 0, 10]], false]],
        [
          "win_viewport",
          fallback,
          [2, 1000, 2, 6, 0, 0, 200, 1, "browser.nvim.viewport-geometry-blocked"],
        ],
        ["flush", []],
      ]),
    ).toEqual({ flushed: true, scroll: null, damage: [], cancelAnimation: true });
  });

  it("prefers exact grid-copy geometry and rejects ambiguous semantic viewports", () => {
    const tracker = new RedrawScrollTracker();
    tracker.observe([["grid_resize", [1, 10, 6]], ["flush", []]]);

    expect(
      tracker.observe([
        ["grid_scroll", [1, 0, 5, 0, 10, 1, 0]],
        ["win_viewport", [2, 1000, 1, 5, 3, 0, 200, 1]],
        ["flush", []],
      ]),
    ).toMatchObject({
      scroll: { grid: 1, top: 0, bottom: 5, rowDelta: 1 },
      cancelAnimation: false,
    });

    expect(
      tracker.observe([
        ["grid_line", [1, 0, 0, [["changed"]], false], [1, 1, 0, [["changed"]], false]],
        [
          "win_viewport",
          [2, 1000, 2, 6, 4, 0, 200, 1],
          [3, 1001, 10, 14, 12, 0, 200, 1],
        ],
        ["flush", []],
      ]),
    ).toEqual({
      flushed: true,
      scroll: null,
      damage: [],
      cancelAnimation: true,
    });

    expect(
      tracker.observe([
        [
          "grid_line",
          [1, 1, 2, [["left", 0, 4]], false],
          [1, 2, 2, [["left", 0, 4]], false],
          [1, 3, 2, [["left", 0, 4]], false],
          [1, 4, 2, [["left", 0, 4]], false],
        ],
        ["grid_cursor_goto", [1, 2, 0]],
        ["win_viewport", [2, 1000, 3, 7, 5, 0, 200, 1]],
        ["flush", []],
      ]),
    ).toMatchObject({ scroll: null, cancelAnimation: true });

    expect(
      tracker.observe([
        [
          "grid_line",
          [1, 1, 2, [["number"]], false],
          [1, 2, 0, [["cursor", 0, 10]], false],
          [1, 3, 2, [["number"]], false],
          [1, 4, 0, [["status", 0, 10]], false],
        ],
        ["grid_cursor_goto", [1, 2, 0]],
        ["win_viewport", [2, 1000, 4, 8, 6, 0, 200, 1]],
        ["flush", []],
      ]),
    ).toMatchObject({ scroll: null, cancelAnimation: true });
  });
});

describe("smooth scroll math", () => {
  it("uses a critically damped spring and converges without overshoot from rest", () => {
    let state = { position: 0, velocity: 0 };
    const positions: number[] = [];
    for (let frame = 0; frame < 90; frame += 1) {
      state = advanceCriticalSpring(state, -4, 1 / 60);
      positions.push(state.position);
    }

    expect(positions[0]).toBeLessThan(0);
    expect(positions.every((position) => position >= -4 && position <= 0)).toBe(true);
    expect(positions.every((position, index) => index === 0 || position <= (positions[index - 1] ?? 0))).toBe(true);
    expect(state.position).toBeCloseTo(-4, 5);
    expect(state.velocity).toBeCloseTo(0, 4);
  });

  it("preserves velocity while retargeting and supports immediate motion disablement", () => {
    const moving = advanceCriticalSpring({ position: 0, velocity: -8 }, -2, 1 / 60);
    const reversed = advanceCriticalSpring({ position: 0, velocity: moving.velocity }, 2, 1 / 60);

    expect(moving.velocity).toBeLessThan(0);
    expect(reversed.position).toBeLessThan(0);
    expect(advanceCriticalSpring(moving, 3, 1, 0)).toEqual({ position: 3, velocity: 0 });
  });

  it("clips end-exclusive regions and rounds movement to physical pixels", () => {
    expect(scrollDrawGeometry(SCROLL, METRICS, -0.333)).toEqual({
      clipX: 30,
      clipY: 40,
      clipWidth: 90,
      clipHeight: 120,
      translationY: -13,
    });
  });

  it("positions ordered incoming rows against fractional interrupted targets", () => {
    expect(scrollIncomingDrawGeometry(SCROLL, METRICS, -0.4, -1.625)).toEqual({
      sourceY: 95,
      height: 65,
      destinationY: 144,
      translationY: 49,
      targetTranslationY: -65,
    });
    expect(scrollIncomingDrawGeometry(SCROLL, METRICS, 0.4, 1.625)).toEqual({
      sourceY: 40,
      height: 65,
      destinationY: -9,
      translationY: -49,
      targetTranslationY: 65,
    });
  });

  it("refills the translated hole of a fixed top float from ordered destination rows", () => {
    expect(
      scrollStationaryShadowDrawGeometry(
        SCROLL,
        { grid: 1, top: 1, bottom: 2, left: 2, right: 8 },
        METRICS,
        0.4,
        1.625,
      ),
    ).toEqual({
      sourceX: 30,
      sourceY: 105,
      width: 90,
      height: 40,
      destinationX: 30,
      destinationY: 56,
    });
    expect(
      scrollStationaryShadowDrawGeometry(
        SCROLL,
        { grid: 1, top: 1, bottom: 2, left: 2, right: 8 },
        METRICS,
        -0.4,
        -1.625,
      ),
    ).toBeNull();
  });
});

type CanvasOperation =
  | {
      readonly kind: "clear";
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly kind: "draw";
      readonly sourceX: number;
      readonly sourceY: number;
      readonly sourceWidth: number;
      readonly sourceHeight: number;
      readonly destinationX: number;
      readonly destinationY: number;
      readonly destinationWidth: number;
      readonly destinationHeight: number;
    }
  | { readonly kind: "rect"; readonly x: number; readonly y: number; readonly width: number; readonly height: number };

class FakeCanvas {
  public width = 0;
  public height = 0;
  public hidden = false;
  public readonly dataset: Record<string, string> = {};
  public readonly style = { transform: "" };
  public readonly operations: CanvasOperation[] = [];
  public readonly drawSources: CanvasImageSource[] = [];
  public readonly ownerDocument = {
    createElement: (): FakeCanvas => new FakeCanvas(),
  };

  public getContext(): CanvasRenderingContext2D {
    const operations = this.operations;
    const drawSources = this.drawSources;
    return {
      beginPath(): void {},
      clearRect(x: number, y: number, width: number, height: number): void {
        operations.push({ kind: "clear", x, y, width, height });
      },
      clip(): void {},
      drawImage(image: CanvasImageSource, ...values: number[]): void {
        drawSources.push(image);
        if (values.length !== 8) {
          return;
        }
        const [sourceX, sourceY, sourceWidth, sourceHeight, destinationX, destinationY, destinationWidth, destinationHeight] =
          values as [number, number, number, number, number, number, number, number];
        operations.push({
          kind: "draw",
          sourceX,
          sourceY,
          sourceWidth,
          sourceHeight,
          destinationX,
          destinationY,
          destinationWidth,
          destinationHeight,
        });
      },
      rect(x: number, y: number, width: number, height: number): void {
        operations.push({ kind: "rect", x, y, width, height });
      },
      restore(): void {},
      save(): void {},
      setTransform(): void {},
    } as unknown as CanvasRenderingContext2D;
  }
}

class FakeAnimationDriver {
  public nowValue = 0;
  private nextHandle = 1;
  private readonly callbacks = new Map<number, FrameRequestCallback>();

  public readonly now = (): number => this.nowValue;

  public readonly requestFrame = (callback: FrameRequestCallback): number => {
    const handle = this.nextHandle;
    this.nextHandle += 1;
    this.callbacks.set(handle, callback);
    return handle;
  };

  public readonly cancelFrame = (handle: number): void => {
    this.callbacks.delete(handle);
  };

  public runNext(timestamp: number): void {
    this.nowValue = timestamp;
    const entry = this.callbacks.entries().next().value as [number, FrameRequestCallback] | undefined;
    if (entry === undefined) {
      return;
    }
    this.callbacks.delete(entry[0]);
    entry[1](timestamp);
  }
}

describe("canvas scroll animation", () => {
  it("masks stationary float regions out of translated captures and the fixed overlay", () => {
    const base = new FakeCanvas();
    base.width = 150;
    base.height = 200;
    const overlay = new FakeCanvas();
    const animator = new CanvasScrollAnimator(
      base as unknown as HTMLCanvasElement,
      overlay as unknown as HTMLCanvasElement,
      () => undefined,
      new FakeAnimationDriver(),
    );
    const scroll: GridScrollRegion = {
      ...SCROLL,
      stationaryRegions: [
        { grid: 1, top: 1, bottom: 2, left: 2, right: 8 },
        { grid: 1, top: 2, bottom: 4, left: 4, right: 6 },
      ],
    };
    animator.resize();
    animator.commit(METRICS);

    expect(animator.prepare(scroll, METRICS)).toBe(true);
    animator.commit(METRICS);
    expect(animator.cursorViewportOffsetRows({ grid: 1, row: 1, column: 4 })).toBe(0);
    expect(animator.cursorViewportOffsetRows({ grid: 1, row: 3, column: 3 })).toBe(1);
    const animatedSources = overlay.drawSources.slice(-2) as unknown as FakeCanvas[];
    expect(animatedSources).toHaveLength(2);
    for (const source of animatedSources) {
      expect(source.operations.filter((operation) => operation.kind === "clear")).toEqual([
        { kind: "clear", x: 30, y: 40, width: 90, height: 40 },
        { kind: "clear", x: 60, y: 80, width: 30, height: 80 },
      ]);
    }
    expect(overlay.operations.filter((operation) => operation.kind === "clear").slice(-3)).toEqual([
      { kind: "clear", x: 0, y: 0, width: 150, height: 200 },
      { kind: "clear", x: 30, y: 40, width: 90, height: 40 },
      { kind: "clear", x: 60, y: 80, width: 30, height: 80 },
    ]);
  });

  it("accepts an initial scroll when a stationary mask crosses the outgoing viewport edge", () => {
    const base = new FakeCanvas();
    base.width = 150;
    base.height = 200;
    const overlay = new FakeCanvas();
    const animator = new CanvasScrollAnimator(
      base as unknown as HTMLCanvasElement,
      overlay as unknown as HTMLCanvasElement,
      () => undefined,
      new FakeAnimationDriver(),
    );
    animator.resize();
    animator.commit(METRICS);

    expect(
      animator.prepare(
        {
          ...SCROLL,
          rowDelta: 2,
          stationaryRegions: [{ grid: 1, top: 2, bottom: 3, left: 2, right: 8 }],
        },
        METRICS,
      ),
    ).toBe(true);
  });

  it("uses the cleaned post-render capture for destination rows and stationary fills", () => {
    const base = new FakeCanvas();
    base.width = 150;
    base.height = 200;
    const overlay = new FakeCanvas();
    const destination = new FakeCanvas();
    destination.width = 150;
    destination.height = 200;
    const animator = new CanvasScrollAnimator(
      base as unknown as HTMLCanvasElement,
      overlay as unknown as HTMLCanvasElement,
      () => undefined,
      new FakeAnimationDriver(),
    );
    const cursorDecorationRegions = [{ grid: 1, top: 2, bottom: 3, left: 2, right: 8 }];
    animator.resize();
    animator.commit(METRICS);

    expect(
      animator.prepare({ ...SCROLL, cursorDecorationRegions }, METRICS),
    ).toBe(true);
    expect(animator.pendingCursorDecorationRegions).toEqual(cursorDecorationRegions);
    animator.commit(METRICS, destination as unknown as HTMLCanvasElement);
    expect(animator.pendingCursorDecorationRegions).toEqual([]);
    const destinationCopy = overlay.drawSources.at(-1) as unknown as FakeCanvas;
    expect(destinationCopy.drawSources).toEqual([destination as unknown as CanvasImageSource]);
  });

  it("retains cursor-decoration cleanup rows across a pending scroll burst", () => {
    const base = new FakeCanvas();
    base.width = 150;
    base.height = 200;
    const overlay = new FakeCanvas();
    const animator = new CanvasScrollAnimator(
      base as unknown as HTMLCanvasElement,
      overlay as unknown as HTMLCanvasElement,
      () => undefined,
      new FakeAnimationDriver(),
    );
    const cursorDecorationRegions = [{ grid: 1, top: 2, bottom: 3, left: 2, right: 8 }];
    animator.resize();
    animator.commit(METRICS);

    expect(animator.prepare({ ...SCROLL, cursorDecorationRegions }, METRICS)).toBe(true);
    expect(animator.prepare(SCROLL, METRICS)).toBe(true);
    expect(animator.pendingCursorDecorationRegions).toEqual(cursorDecorationRegions);
  });

  it("refuses stationary regions that escape their scroll viewport", () => {
    const base = new FakeCanvas();
    base.width = 150;
    base.height = 200;
    const overlay = new FakeCanvas();
    const animator = new CanvasScrollAnimator(
      base as unknown as HTMLCanvasElement,
      overlay as unknown as HTMLCanvasElement,
      () => undefined,
      new FakeAnimationDriver(),
    );
    animator.resize();
    animator.commit(METRICS);

    expect(
      animator.prepare(
        {
          ...SCROLL,
          stationaryRegions: [{ grid: 1, top: 0, bottom: 2, left: 2, right: 8 }],
        },
        METRICS,
      ),
    ).toBe(false);
  });

  it("retains the clean source across interruptions and settles on the final canvas", () => {
    const base = new FakeCanvas();
    base.width = 150;
    base.height = 200;
    const overlay = new FakeCanvas();
    const driver = new FakeAnimationDriver();
    const animator = new CanvasScrollAnimator(
      base as unknown as HTMLCanvasElement,
      overlay as unknown as HTMLCanvasElement,
      () => undefined,
      driver,
    );
    animator.resize();
    animator.commit(METRICS);

    expect(animator.prepare(SCROLL, METRICS)).toBe(true);
    animator.commit(METRICS);
    expect(overlay.hidden).toBe(false);
    expect(overlay.dataset.scrollState).toBe("animating");
    expect(overlay.dataset.scrollAnimationCount).toBe("1");
    expect(animator.cursorViewportOffsetRows({ grid: 1, row: 2, column: 4 })).toBe(1);
    expect(animator.cursorViewportOffsetRows({ grid: 1, row: 2, column: 1 })).toBe(0);
    expect(animator.cursorViewportOffsetRows({ grid: 1, row: 4, column: 4 })).toBe(0);
    expect(overlay.operations).toContainEqual({ kind: "rect", x: 30, y: 40, width: 90, height: 120 });
    expect(overlay.operations.filter((operation) => operation.kind === "draw")).toEqual([
      {
        kind: "draw",
        sourceX: 30,
        sourceY: 40,
        sourceWidth: 90,
        sourceHeight: 120,
        destinationX: 30,
        destinationY: 40,
        destinationWidth: 90,
        destinationHeight: 120,
      },
      {
        kind: "draw",
        sourceX: 30,
        sourceY: 120,
        sourceWidth: 90,
        sourceHeight: 40,
        destinationX: 30,
        destinationY: 160,
        destinationWidth: 90,
        destinationHeight: 40,
      },
    ]);

    driver.runNext(100);
    const firstOffset = Number(overlay.dataset.scrollOffset);
    expect(firstOffset).toBeLessThan(0);
    expect(firstOffset).toBeGreaterThan(-1);

    expect(animator.prepare(SCROLL, METRICS)).toBe(true);
    animator.commit(METRICS);
    expect(overlay.dataset.scrollAnimationCount).toBe("2");
    driver.runNext(200);
    expect(Number(overlay.dataset.scrollOffset)).toBeLessThan(firstOffset);

    for (let timestamp = 216; timestamp <= 1_500; timestamp += 16) {
      driver.runNext(timestamp);
    }
    const finalDraws = overlay.operations.filter((operation) => operation.kind === "draw").slice(-2);
    const outgoing = finalDraws[0];
    const incoming = finalDraws[1];
    expect(outgoing?.kind).toBe("draw");
    expect(incoming?.kind).toBe("draw");
    expect(
      Math.abs(
        (outgoing?.kind === "draw" ? outgoing.destinationY - 40 : 0) - -2 * 40,
      ),
    ).toBeLessThan(1);
    expect(incoming?.kind === "draw" ? incoming.destinationY : 0).toBe(
      outgoing?.kind === "draw" ? outgoing.destinationY + outgoing.destinationHeight : 0,
    );
    expect(overlay.hidden).toBe(true);
    expect(overlay.dataset.scrollState).toBe("idle");
    expect(Number(overlay.dataset.lastScrollFrameCount)).toBeGreaterThan(1);
  });

  it("refreshes incoming pixels while keeping the translated source moving", () => {
    const base = new FakeCanvas();
    base.width = 150;
    base.height = 200;
    const overlay = new FakeCanvas();
    const driver = new FakeAnimationDriver();
    const animator = new CanvasScrollAnimator(
      base as unknown as HTMLCanvasElement,
      overlay as unknown as HTMLCanvasElement,
      () => undefined,
      driver,
    );
    animator.resize();
    animator.commit(METRICS);
    expect(animator.prepare(SCROLL, METRICS)).toBe(true);
    animator.commit(METRICS);

    animator.invalidate([{ grid: 1, top: 4, bottom: 5, left: 0, right: 10 }]);
    animator.commit(METRICS);
    expect(overlay.dataset.scrollState).toBe("animating");
    const destinationBeforeRefresh = overlay.drawSources.at(-1);

    animator.invalidate([{ grid: 1, top: 2, bottom: 3, left: 0, right: 10 }]);
    animator.commit(METRICS);
    expect(overlay.drawSources.at(-1)).not.toBe(destinationBeforeRefresh);
    driver.runNext(100);
    expect(overlay.dataset.scrollState).toBe("animating");

    animator.commit(METRICS);
    expect(overlay.dataset.scrollState).toBe("animating");
  });

  it("rebases onto the authoritative grid instead of canceling at the viewport travel limit", () => {
    const base = new FakeCanvas();
    base.width = 150;
    base.height = 200;
    const overlay = new FakeCanvas();
    const animator = new CanvasScrollAnimator(
      base as unknown as HTMLCanvasElement,
      overlay as unknown as HTMLCanvasElement,
      () => undefined,
      new FakeAnimationDriver(),
    );
    animator.resize();
    animator.commit(METRICS);

    expect(animator.prepare(SCROLL, METRICS)).toBe(true);
    animator.commit(METRICS);
    const initialSource = overlay.drawSources.at(-1);
    expect(animator.prepare(SCROLL, METRICS)).toBe(true);
    animator.commit(METRICS);
    expect(overlay.dataset.scrollTargetTranslationY).toBe("-80");

    expect(animator.prepare(SCROLL, METRICS)).toBe(true);
    animator.commit(METRICS);
    expect(overlay.dataset.scrollState).toBe("animating");
    expect(overlay.dataset.scrollTargetTranslationY).toBe("-40");
    expect(overlay.drawSources.at(-1)).not.toBe(initialSource);
  });

  it("preserves momentum while stationary float masks change inside the same viewport", () => {
    const base = new FakeCanvas();
    base.width = 150;
    base.height = 200;
    const overlay = new FakeCanvas();
    const driver = new FakeAnimationDriver();
    const animator = new CanvasScrollAnimator(
      base as unknown as HTMLCanvasElement,
      overlay as unknown as HTMLCanvasElement,
      () => undefined,
      driver,
    );
    const first = {
      ...SCROLL,
      stationaryRegions: [{ grid: 1, top: 1, bottom: 2, left: 2, right: 8 }],
    };
    const second = {
      ...SCROLL,
      stationaryRegions: [{ grid: 1, top: 2, bottom: 3, left: 2, right: 8 }],
    };
    animator.resize();
    animator.commit(METRICS);
    expect(animator.prepare(first, METRICS)).toBe(true);
    animator.commit(METRICS);
    driver.runNext(100);
    expect(Number(overlay.dataset.scrollOffset)).toBeLessThan(0);

    expect(animator.prepare(second, METRICS)).toBe(true);
    animator.commit(METRICS);
    expect(overlay.dataset.scrollAnimationCount).toBe("2");
    expect(Number(overlay.dataset.scrollVelocity)).toBeLessThan(0);
    driver.runNext(116);
    expect(Number(overlay.dataset.scrollOffset)).toBeLessThan(0);

    const retainedSource = [...overlay.drawSources]
      .reverse()
      .find((source) =>
        (source as unknown as FakeCanvas).operations.some(
          (operation) => operation.kind === "clear" && operation.y === 40 && operation.height === 40,
        ),
      ) as unknown as FakeCanvas;
    expect(retainedSource.operations.filter((operation) => operation.kind === "clear")).toEqual([
      { kind: "clear", x: 30, y: 40, width: 90, height: 40 },
      { kind: "clear", x: 30, y: 40, width: 90, height: 80 },
    ]);
    expect(overlay.operations.filter((operation) => operation.kind === "clear").slice(-2)).toEqual([
      { kind: "clear", x: 0, y: 0, width: 150, height: 200 },
      { kind: "clear", x: 30, y: 80, width: 90, height: 40 },
    ]);
    expect(overlay.dataset.scrollState).toBe("animating");
  });

  it("snaps immediately for reduced motion", () => {
    const base = new FakeCanvas();
    base.width = 150;
    base.height = 200;
    const overlay = new FakeCanvas();
    const animator = new CanvasScrollAnimator(
      base as unknown as HTMLCanvasElement,
      overlay as unknown as HTMLCanvasElement,
      () => undefined,
      new FakeAnimationDriver(),
    );
    animator.resize();
    animator.commit(METRICS);
    animator.setReducedMotion(true);

    expect(animator.prepare(SCROLL, METRICS)).toBe(false);
    animator.commit(METRICS);
    expect(overlay.dataset.reducedMotion).toBe("true");
    expect(overlay.hidden).toBe(true);
    expect(overlay.dataset.scrollAnimationCount).toBe("0");
  });
});
