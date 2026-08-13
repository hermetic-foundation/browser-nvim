import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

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

  it("adds a measured wheel delta only when Neovim omits native scroll motion", () => {
    const window = { data: new Uint8Array([1]) };
    const repaint = [["grid_line", [2, 0, 0, [["line"]], false]], ["flush", []]];
    expect(sessionInternals.hasGridRedraw(repaint, 2)).toBe(true);
    expect(sessionInternals.addWheelDelta(repaint, 2, window, 3)).toEqual([
      ["grid_line", [2, 0, 0, [["line"]], false]],
      ["win_viewport", [2, window, 0, 0, 0, 0, 0, 3]],
      ["flush", []],
    ]);

    const native = [["win_viewport", [2, window, 1, 10, 2, 0, 20, 3]], ["flush", []]];
    expect(sessionInternals.hasNativeGridDelta(native, 2)).toBe(true);
    expect(sessionInternals.addWheelDelta(native, 2, window, 3)).toBe(native);
  });

  it("tracks the Neovim window handle for each live multigrid window", () => {
    const windows = new Map<number, unknown>();
    const first = { data: new Uint8Array([1]) };
    const second = { data: new Uint8Array([2]) };
    sessionInternals.updateGridWindows(
      [["win_pos", [2, first, 0, 0, 20, 10]], ["win_float_pos", [3, second, "NW", 1, 2, 3, true, 50]]],
      windows,
    );
    expect(windows).toEqual(new Map([[2, first], [3, second]]));
    sessionInternals.updateGridWindows([["grid_destroy", [2]]], windows);
    expect(windows).toEqual(new Map([[3, second]]));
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

  it("keeps Neovim alive and accepts a replacement transport during daemon restart", async () => {
    const fake = createFakeProcess();
    const first = createFakeSocket();
    const second = createFakeSocket();
    const session = new NvimSession(first, {
      executable: "nvim",
      arguments: ["--clean"],
      cwd: "/tmp",
      persistent: true,
      sessionId: "0123456789abcdef0123456789abcdef",
      spawnProcess: () => fake.child,
    });

    (first as unknown as EventEmitter).emit("close", 1012, Buffer.from("daemon restarting"));
    expect(fake.stdin.writableEnded).toBe(false);
    session.reconnect(second);
    expect(second.send).toHaveBeenCalledWith(
      JSON.stringify({ type: "starting", protocolVersion: 1 }),
    );

    const closed = session.close();
    (fake.child as unknown as EventEmitter).emit("exit", 0, null);
    await expect(closed).resolves.toMatchObject({ code: 0, requested: true });
  });
});
