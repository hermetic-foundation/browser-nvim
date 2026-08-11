import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { encode, ExtData } from "@msgpack/msgpack";
import WebSocket from "ws";
import { describe, expect, it, vi } from "vitest";

import { NvimSession, sessionInternals } from "./session";

interface FakeProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly signals: NodeJS.Signals[];
  readonly stdin: PassThrough;
}

function createFakeProcess(): FakeProcess {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const signals: NodeJS.Signals[] = [];
  const shape = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    pid: 42,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: (signal: NodeJS.Signals = "SIGTERM") => {
      signals.push(signal);
      if (signal === "SIGKILL") {
        shape.signalCode = signal;
        emitter.emit("exit", null, signal);
      }
      return true;
    },
  });
  return { child: shape as unknown as ChildProcessWithoutNullStreams, signals, stdin };
}

function createFakeSocket(): WebSocket {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    close: vi.fn(),
  }) as unknown as WebSocket;
}

describe("Neovim session internals", () => {
  it("reads supported UI metadata", () => {
    expect(
      sessionInternals.parseApiMetadata([
        1,
        {
          version: { major: 0, minor: 12, patch: 4, prerelease: false },
          ui_options: ["rgb", "ext_linegrid"],
        },
      ]),
    ).toEqual({
      version: { major: 0, minor: 12, patch: 4, prerelease: false },
      uiOptions: ["rgb", "ext_linegrid"],
    });
  });

  it("targets and enriches semantic viewport redraws with composed-grid geometry", () => {
    const events = [
      ["win_viewport", [2, 1000, 0, 20, 10, 0, 200, 0], [2, 1000, 3, 23, 11, 0, 200, 3]],
      ["win_viewport", [3, 1001, 4, 18, 12, 0, 200, -2]],
      ["flush", []],
    ];

    expect(sessionInternals.viewportGeometryTargets(events)).toEqual([
      { grid: 2, window: 1000 },
      { grid: 3, window: 1001 },
    ]);
    const left = sessionInternals.parseViewportGeometry([2, 22, 0, 80, []], { grid: 2, window: 1000 });
    const right = sessionInternals.parseViewportGeometry([4, 18, 41, 80, []], { grid: 3, window: 1001 });
    expect(left).not.toBeNull();
    expect(right).not.toBeNull();
    const geometries = new Map([
      ["2:1000", left as NonNullable<typeof left>],
      ["3:1001", right as NonNullable<typeof right>],
    ]);

    expect(sessionInternals.enrichViewportEvents(events, geometries)).toEqual([
      [
        "win_viewport",
        [2, 1000, 0, 20, 10, 0, 200, 0],
        [2, 1000, 3, 23, 11, 0, 200, 3, "browser.nvim.viewport-geometry", 2, 22, 0, 80, []],
      ],
      [
        "win_viewport",
        [3, 1001, 4, 18, 12, 0, 200, -2, "browser.nvim.viewport-geometry", 4, 18, 41, 80, []],
      ],
      ["flush", []],
    ]);
  });

  it("decodes Neovim EXT window handles when targeting and enriching viewport redraws", () => {
    const window = new ExtData(1, encode(1000));
    const events = [["win_viewport", [2, window, 3, 23, 11, 0, 200, 3]], ["flush", []]];

    expect(sessionInternals.viewportGeometryTargets(events)).toEqual([{ grid: 2, window }]);
    const geometry = sessionInternals.parseViewportGeometry([2, 22, 0, 80, []], { grid: 2, window });
    expect(geometry).not.toBeNull();
    expect(
      sessionInternals.enrichViewportEvents(
        events,
        new Map([["2:1000", geometry as NonNullable<typeof geometry>]]),
      ),
    ).toEqual([
      [
        "win_viewport",
        [2, window, 3, 23, 11, 0, 200, 3, "browser.nvim.viewport-geometry", 2, 22, 0, 80, []],
      ],
      ["flush", []],
    ]);
  });

  it("enriches an inactive wheel-target repaint from measured viewport movement", () => {
    const before = sessionInternals.parseWheelViewport([
      "ok",
      1004,
      486,
      1,
      30,
      79,
      158,
      [[2, 5, 106, 158]],
    ]);
    const after = sessionInternals.parseWheelViewport([
      "ok",
      1004,
      489,
      1,
      30,
      79,
      158,
      [[3, 6, 106, 158]],
    ]);
    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    const scroll = sessionInternals.wheelViewportScroll(before, after);
    expect(scroll).not.toBeNull();

    const repaint = [["grid_line", [1, 2, 79, [["line", 0, 79]], false]], ["flush", []]];
    expect(sessionInternals.hasViewportDamage(repaint, after as NonNullable<typeof after>)).toBe(true);
    expect(sessionInternals.enrichWheelViewportScroll(repaint, scroll as NonNullable<typeof scroll>)).toEqual([
      ["grid_line", [1, 2, 79, [["line", 0, 79]], false]],
      [
        "win_viewport",
        [
          1,
          1004,
          488,
          517,
          0,
          0,
          0,
          3,
          "browser.nvim.wheel-viewport-geometry",
          1,
          30,
          79,
          158,
          [
            [2, 5, 106, 158],
            [3, 6, 106, 158],
          ],
        ],
      ],
      ["flush", []],
    ]);

    expect(
      sessionInternals.enrichWheelViewportScroll(
        [["grid_scroll", [1, 1, 30, 79, 158, 3, 0]], ["flush", []]],
        scroll as NonNullable<typeof scroll>,
      ),
    ).toEqual([["grid_scroll", [1, 1, 30, 79, 158, 3, 0]], ["flush", []]]);
  });

  it("normalizes stationary float rectangles and carries them in viewport enrichment", () => {
    const target = { grid: 2, window: 1000 };
    const geometry = sessionInternals.parseViewportGeometry(
      [
        2,
        22,
        0,
        80,
        [
          [8, 11, 40, 70],
          [3, 5, 0, 80],
          [8, 11, 40, 70],
        ],
      ],
      target,
    );

    expect(geometry).toEqual({
      ...target,
      top: 2,
      bottom: 22,
      left: 0,
      right: 80,
      stationaryRectangles: [
        { top: 3, bottom: 5, left: 0, right: 80 },
        { top: 8, bottom: 11, left: 40, right: 70 },
      ],
    });
    expect(
      sessionInternals.enrichViewportEvents(
        [["win_viewport", [2, 1000, 3, 23, 11, 0, 200, 3]], ["flush", []]],
        new Map([["2:1000", geometry as NonNullable<typeof geometry>]]),
      ),
    ).toEqual([
      [
        "win_viewport",
        [
          2,
          1000,
          3,
          23,
          11,
          0,
          200,
          3,
          "browser.nvim.viewport-geometry",
          2,
          22,
          0,
          80,
          [
            [3, 5, 0, 80],
            [8, 11, 40, 70],
          ],
        ],
      ],
      ["flush", []],
    ]);
  });

  it("rejects malformed or out-of-viewport stationary float rectangles", () => {
    const target = { grid: 2, window: 1000 };
    const invalidRectangles = [
      [[1, 3, 0, 10]],
      [[3, 23, 0, 10]],
      [[3, 4, -1, 10]],
      [[3, 4, 0, 81]],
      [[3, 3, 0, 10]],
      [[3, 4, 10, 10]],
      [[3, 4, 0]],
      ["rectangle"],
    ];
    for (const rectangles of invalidRectangles) {
      expect(sessionInternals.parseViewportGeometry([2, 22, 0, 80, rectangles], target)).toBeNull();
    }
    expect(sessionInternals.parseViewportGeometry([2, 22, 0, 80], target)).toBeNull();
  });

  it("marks semantic viewport redraws whose geometry is deliberately unsafe", () => {
    const events = [["win_viewport", [2, 1000, 3, 23, 11, 0, 200, 3]], ["flush", []]];

    expect(sessionInternals.enrichViewportEvents(events, new Map(), new Set(["2:1000"]))).toEqual([
      [
        "win_viewport",
        [2, 1000, 3, 23, 11, 0, 200, 3, "browser.nvim.viewport-geometry-blocked"],
      ],
      ["flush", []],
    ]);
  });

  it("enriches only a stable geometry snapshot and reconfirms layout changes", () => {
    const target = { grid: 2, window: 1000 };
    const original = sessionInternals.parseViewportGeometry([2, 22, 0, 80, []], target);
    const resized = sessionInternals.parseViewportGeometry([2, 18, 0, 80, []], target);
    expect(original).not.toBeNull();
    expect(resized).not.toBeNull();

    const seeded = sessionInternals.observeViewportGeometry(undefined, original);
    expect(seeded).toMatchObject({ safeToEnrich: false, snapshot: { stable: true } });
    const stable = sessionInternals.observeViewportGeometry(seeded.snapshot, original);
    expect(stable).toMatchObject({ safeToEnrich: true, snapshot: { stable: true } });

    const changed = sessionInternals.observeViewportGeometry(stable.snapshot, resized);
    expect(changed).toMatchObject({ safeToEnrich: false, snapshot: { stable: false } });
    const confirmed = sessionInternals.observeViewportGeometry(changed.snapshot, resized);
    expect(confirmed).toMatchObject({ safeToEnrich: true, snapshot: { stable: true } });
    expect(sessionInternals.observeViewportGeometry(confirmed.snapshot, resized)).toMatchObject({
      safeToEnrich: true,
      snapshot: { stable: true },
    });
    expect(sessionInternals.observeViewportGeometry(stable.snapshot, null)).toMatchObject({
      safeToEnrich: false,
      snapshot: { geometry: null, stable: false },
    });

    const withFloats = sessionInternals.parseViewportGeometry(
      [2, 22, 0, 80, [[2, 4, 0, 20]]],
      target,
    );
    const reorderedDuplicates = sessionInternals.parseViewportGeometry(
      [
        2,
        22,
        0,
        80,
        [
          [2, 4, 0, 20],
          [2, 4, 0, 20],
        ],
      ],
      target,
    );
    expect(sessionInternals.observeViewportGeometry(undefined, withFloats).snapshot).toMatchObject({
      geometry: withFloats,
    });
    expect(
      sessionInternals.observeViewportGeometry(
        { geometry: withFloats, stable: true },
        reorderedDuplicates,
      ),
    ).toMatchObject({ safeToEnrich: true, snapshot: { stable: true } });
    expect(sessionInternals.observeViewportGeometry(stable.snapshot, withFloats)).toMatchObject({
      enrichment: withFloats,
      safeToEnrich: true,
      snapshot: { geometry: withFloats, stable: true },
    });

    const movedFloats = sessionInternals.parseViewportGeometry(
      [2, 22, 0, 80, [[3, 5, 0, 20]]],
      target,
    );
    expect(
      sessionInternals.observeViewportGeometry(
        { geometry: withFloats, stable: true },
        movedFloats,
      ),
    ).toEqual({
      enrichment: {
        ...movedFloats,
        stationaryRectangles: [
          { top: 2, bottom: 4, left: 0, right: 20 },
          { top: 3, bottom: 5, left: 0, right: 20 },
        ],
      },
      safeToEnrich: true,
      snapshot: { geometry: movedFloats, stable: true },
    });
  });

  it("parses batched geometry results and rejects malformed batches", () => {
    const targets = [
      { grid: 2, window: 1000 },
      { grid: 3, window: 1001 },
      { grid: 4, window: 1002 },
    ];

    expect(
      sessionInternals.parseViewportGeometryResults(
        [
          ["ok", 2, 22, 0, 80, []],
          ["blocked"],
          ["unsupported"],
        ],
        targets,
      ),
    ).toEqual([
      {
        geometry: {
          grid: 2,
          window: 1000,
          top: 2,
          bottom: 22,
          left: 0,
          right: 80,
          stationaryRectangles: [],
        },
        status: "ok",
      },
      { status: "blocked" },
      { status: "unsupported" },
    ]);
    expect(sessionInternals.parseViewportGeometryResults([["ok", 2, 22, 0, 80, []]], targets)).toBeNull();
    expect(
      sessionInternals.parseViewportGeometryResults(
        [["ok", 2, 22, 0, 80, []], ["blocked", "extra"], ["unsupported"]],
        targets,
      ),
    ).toBeNull();
  });

  it("tracks primary-grid bounds and rejects geometry outside them", () => {
    expect(
      sessionInternals.primaryGridDimensionsUpdate([
        ["grid_resize", [2, 20, 10], [1, 80, 24]],
        ["flush", []],
      ]),
    ).toEqual({ columns: 80, rows: 24 });
    expect(sessionInternals.primaryGridDimensionsUpdate([["grid_destroy", [1]]])).toBeNull();
    expect(sessionInternals.primaryGridDimensionsUpdate([["grid_line", [1, 0, 0, [["x"]], false]]])).toBeUndefined();

    const target = { grid: 2, window: 1000 };
    const inside = sessionInternals.parseViewportGeometry([2, 23, 0, 80, []], target);
    const tooTall = sessionInternals.parseViewportGeometry([2, 25, 0, 80, []], target);
    expect(inside).not.toBeNull();
    expect(tooTall).not.toBeNull();
    expect(sessionInternals.geometryFitsGrid(inside as NonNullable<typeof inside>, { columns: 80, rows: 24 })).toBe(true);
    expect(
      sessionInternals.geometryFitsGrid(tooTall as NonNullable<typeof tooTall>, { columns: 80, rows: 24 }),
    ).toBe(false);
    expect(sessionInternals.geometryFitsGrid(inside as NonNullable<typeof inside>, null)).toBe(false);
  });

  it("slices partially accepted UTF-8 input at character boundaries", () => {
    expect(sessionInternals.remainingInputAfterBytes("abλ界", 4)).toBe("界");
    expect(sessionInternals.remainingInputAfterBytes("abλ界", 7)).toBe("");
  });

  it("rejects inconsistent or stalled input byte counts", () => {
    expect(() => sessionInternals.remainingInputAfterBytes("λ", 0)).toThrow(/no progress/);
    expect(() => sessionInternals.remainingInputAfterBytes("λ", 1)).toThrow(/middle/);
    expect(() => sessionInternals.remainingInputAfterBytes("λ", 3)).toThrow(/2-byte input/);
  });

  it("retries a full Neovim input buffer without dropping Unicode keys", async () => {
    const requests: string[] = [];
    const consumed = [0, 0, 2, 3];
    const waits = vi.fn(async () => undefined);

    await sessionInternals.writeNvimInput(
      "λ界",
      async (remaining) => {
        requests.push(remaining);
        return consumed.shift() ?? 0;
      },
      waits,
    );

    expect(requests).toEqual(["λ界", "λ界", "λ界", "界"]);
    expect(waits).toHaveBeenCalledTimes(2);
  });

  it("bounds retries when Neovim's input buffer never makes progress", async () => {
    const waits = vi.fn(async () => undefined);

    await expect(
      sessionInternals.writeNvimInput("x", async () => 0, waits, 2),
    ).rejects.toThrow("nvim_input made no progress after 2 retries");
    expect(waits).toHaveBeenCalledTimes(2);
  });

  it("bounds teardown by closing stdin, then escalating from TERM to KILL", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeProcess();
      const spawned: { executable?: string; arguments?: readonly string[]; cwd?: string } = {};
      const session = new NvimSession(createFakeSocket(), {
        executable: "nvim",
        arguments: ["--clean"],
        cwd: "/tmp",
        closeGracePeriodMs: 10,
        terminateGracePeriodMs: 20,
        spawnProcess: (executable, arguments_, cwd) => {
          spawned.executable = executable;
          spawned.arguments = arguments_;
          spawned.cwd = cwd;
          return fake.child;
        },
      });

      expect(spawned).toEqual({
        executable: "nvim",
        arguments: [
          "--embed",
          "--cmd",
          "let g:browser_nvim = v:true | setglobal scrolloff=5",
          "--clean",
        ],
        cwd: "/tmp",
      });

      const closed = session.close();
      expect(session.close()).toBe(closed);
      expect(fake.stdin.writableEnded).toBe(true);

      await vi.advanceTimersByTimeAsync(9);
      expect(fake.signals).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.signals).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(20);
      expect(fake.signals).toEqual(["SIGTERM", "SIGKILL"]);

      await expect(closed).resolves.toMatchObject({
        code: null,
        signal: "SIGKILL",
        requested: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
