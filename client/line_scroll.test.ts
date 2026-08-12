import { describe, expect, it } from "vitest";

import { NvimGridState } from "./grid";
import { resolveGridLayouts } from "./layout";
import {
  boundedMomentumVelocity,
  LineScrollAnimator,
  multigridScrollDeltas,
  scrollVelocityImpulse,
} from "./line_scroll";

class FakeAnimationDriver {
  private callback: FrameRequestCallback | null = null;
  private timestamp = 0;

  public now = (): number => this.timestamp;

  public requestFrame = (callback: FrameRequestCallback): number => {
    this.callback = callback;
    return 1;
  };

  public cancelFrame = (): void => {
    this.callback = null;
  };

  public advance(milliseconds: number): void {
    this.timestamp += milliseconds;
    const callback = this.callback;
    this.callback = null;
    callback?.(this.timestamp);
  }
}

function lineLabels(animator: LineScrollAnimator, grid: number): Array<string | null> {
  return (
    animator
      .views()
      .get(grid)
      ?.rows.map((row) => row?.cells.map((cell) => cell.text).join("") ?? null) ?? []
  );
}

describe("multigrid line scrolling", () => {
  it("ramps source-specific impulses while bounding accumulated velocity", () => {
    const keyboard = scrollVelocityImpulse("keyboard", 1, 0);
    const repeatedKeyboard = scrollVelocityImpulse("keyboard", 1, 4);
    const wheel = scrollVelocityImpulse("wheel", 1, 0);

    expect(keyboard).toBeGreaterThan(0);
    expect(repeatedKeyboard).toBeGreaterThan(keyboard);
    expect(wheel).toBeGreaterThan(keyboard);
    expect(boundedMomentumVelocity(19, 100)).toBe(20);
    expect(boundedMomentumVelocity(-19, -100)).toBe(-20);
  });

  it("prefers semantic viewport deltas and accepts exact inner-grid copies", () => {
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 20, 10], [2, 10, 6]],
      ["win_pos", [2, 1000, 1, 2, 10, 6]],
      ["win_viewport_margins", [2, 1000, 1, 1, 0, 0]],
      ["flush", []],
    ]);
    const layouts = resolveGridLayouts(state.snapshot());

    expect(
      multigridScrollDeltas(
        [
          ["grid_scroll", [2, 1, 5, 0, 10, 1, 0]],
          ["win_viewport", [2, 1000, 5, 9, 6, 0, 100, 2]],
          ["flush", []],
        ],
        layouts,
      ),
    ).toEqual(new Map([[2, 2]]));
    expect(
      multigridScrollDeltas([["grid_scroll", [2, 1, 5, 0, 10, -1, 0]]], layouts),
    ).toEqual(new Map([[2, -1]]));
    expect(
      multigridScrollDeltas([["grid_scroll", [2, 0, 6, 0, 10, 1, 0]]], layouts),
    ).toEqual(new Map());
  });

  it("synchronizes updated rows into an active retained-line animation", () => {
    const driver = new FakeAnimationDriver();
    let frames = 0;
    const animator = new LineScrollAnimator(() => {
      frames += 1;
    }, driver);
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 10, 3], [2, 1, 3]],
      ["grid_line", [2, 0, 0, [["A", 0]], false], [2, 1, 0, [["B-old", 9]], false], [2, 2, 0, [["C", 0]], false]],
      ["win_pos", [2, 1000, 0, 0, 1, 3]],
      ["flush", []],
    ]);
    animator.synchronize(state.snapshot(), [], resolveGridLayouts(state.snapshot()));

    const scrollEvents = [
      ["grid_scroll", [2, 0, 3, 0, 1, 1, 0]],
      ["grid_line", [2, 0, 0, [["B-new", 0]], false], [2, 1, 0, [["C", 0]], false], [2, 2, 0, [["D", 0]], false]],
      ["win_viewport", [2, 1000, 1, 4, 2, 0, 100, 1]],
      ["flush", []],
    ];
    state.applyRedraw(scrollEvents);
    const snapshot = state.snapshot();
    animator.synchronize(snapshot, scrollEvents, resolveGridLayouts(snapshot));

    expect(animator.views().get(2)?.position).toBe(-1);
    expect(lineLabels(animator, 2)).toEqual(["A", "B-new", "C", "D"]);
    expect(animator.viewportOffsetRows(2)).toBe(1);
    expect(animator.diagnostics().lastDeltas).toEqual(new Map([[2, 1]]));

    animator.synchronize(snapshot, [["grid_line", [2, 1, 0, [["C", 0]], false]]], resolveGridLayouts(snapshot));
    expect(animator.diagnostics().lastDeltas).toEqual(new Map([[2, 1]]));

    driver.advance(16);
    expect(animator.views().get(2)?.position).toBeGreaterThan(-1);
    expect(frames).toBe(1);
  });

  it("limits a late callback to one display-sized spring step", () => {
    const driver = new FakeAnimationDriver();
    const animator = new LineScrollAnimator(() => undefined, driver);
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 10, 3], [2, 1, 3]],
      ["grid_line", [2, 0, 0, [["A"]], false], [2, 1, 0, [["B"]], false], [2, 2, 0, [["C"]], false]],
      ["win_pos", [2, 1000, 0, 0, 1, 3]],
      ["flush", []],
    ]);
    animator.synchronize(state.snapshot(), [], resolveGridLayouts(state.snapshot()));
    const events = [
      ["grid_line", [2, 0, 0, [["B"]], false], [2, 1, 0, [["C"]], false], [2, 2, 0, [["D"]], false]],
      ["win_viewport", [2, 1000, 1, 4, 2, 0, 10, 1]],
      ["flush", []],
    ];
    state.applyRedraw(events);
    animator.synchronize(state.snapshot(), events, resolveGridLayouts(state.snapshot()));

    driver.advance(100);

    const position = animator.views().get(2)?.position;
    expect(position).toBeDefined();
    expect(position).toBeLessThan(-0.85);
    expect(position).toBeGreaterThan(-0.98);
    expect(animator.diagnostics().frameCount).toBe(1);
  });

  it("preserves velocity when an in-flight scroll reverses direction", () => {
    const driver = new FakeAnimationDriver();
    const animator = new LineScrollAnimator(() => undefined, driver);
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 10, 3], [2, 1, 3]],
      ["grid_line", [2, 0, 0, [["A"]], false], [2, 1, 0, [["B"]], false], [2, 2, 0, [["C"]], false]],
      ["win_pos", [2, 1000, 0, 0, 1, 3]],
      ["flush", []],
    ]);
    animator.synchronize(state.snapshot(), [], resolveGridLayouts(state.snapshot()));
    const down = [
      ["grid_line", [2, 0, 0, [["B"]], false], [2, 1, 0, [["C"]], false], [2, 2, 0, [["D"]], false]],
      ["win_viewport", [2, 1000, 1, 4, 2, 0, 10, 1]],
      ["flush", []],
    ];
    state.applyRedraw(down);
    animator.synchronize(state.snapshot(), down, resolveGridLayouts(state.snapshot()));
    driver.advance(16);
    const velocityBeforeReverse = animator.diagnostics().velocities.get(2) ?? 0;
    expect(velocityBeforeReverse).toBeGreaterThan(0);

    const up = [
      ["grid_line", [2, 0, 0, [["A"]], false], [2, 1, 0, [["B"]], false], [2, 2, 0, [["C"]], false]],
      ["win_viewport", [2, 1000, 0, 3, 1, 0, 10, -1]],
      ["flush", []],
    ];
    state.applyRedraw(up);
    animator.synchronize(state.snapshot(), up, resolveGridLayouts(state.snapshot()));

    expect(animator.diagnostics().velocities.get(2)).toBeCloseTo(velocityBeforeReverse, 8);
    expect(animator.views().get(2)?.position).toBeGreaterThan(0);
    for (let frame = 0; frame < 10 && (animator.diagnostics().velocities.get(2) ?? 0) >= 0; frame += 1) {
      driver.advance(16);
    }
    expect(animator.diagnostics().velocities.get(2)).toBeLessThan(0);
    expect(animator.diagnostics().animationCount).toBe(1);
  });

  it("accelerates confirmed repeated input, coasts after release, and brakes on reversal", () => {
    const driver = new FakeAnimationDriver();
    const animator = new LineScrollAnimator(() => undefined, driver);
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 10, 3], [2, 1, 3]],
      ["grid_line", [2, 0, 0, [["A"]], false], [2, 1, 0, [["B"]], false], [2, 2, 0, [["C"]], false]],
      ["win_pos", [2, 1000, 0, 0, 1, 3]],
      ["flush", []],
    ]);
    animator.synchronize(state.snapshot(), [], resolveGridLayouts(state.snapshot()));

    const scroll = (labels: readonly string[], delta: -1 | 1): void => {
      const events = [
        ["grid_line", [2, 0, 0, [[labels[0]]], false], [2, 1, 0, [[labels[1]]], false], [2, 2, 0, [[labels[2]]], false]],
        ["win_viewport", [2, 1000, 1, 4, 2, 0, 10, delta]],
        ["flush", []],
      ];
      state.applyRedraw(events);
      animator.synchronize(state.snapshot(), events, resolveGridLayouts(state.snapshot()));
    };

    animator.noteInput("keyboard", 1);
    scroll(["B", "C", "D"], 1);
    const firstVelocity = animator.diagnostics().velocities.get(2) ?? 0;
    expect(firstVelocity).toBeCloseTo(scrollVelocityImpulse("keyboard", 1, 0));
    expect(animator.diagnostics().lastInputSources.get(2)).toBe("keyboard");

    driver.advance(16);
    animator.noteInput("keyboard", 1);
    scroll(["C", "D", "E"], 1);
    const acceleratedVelocity = animator.diagnostics().velocities.get(2) ?? 0;
    expect(acceleratedVelocity).toBeGreaterThan(firstVelocity);
    expect(animator.diagnostics().lastVelocityImpulses.get(2)).toBeGreaterThan(firstVelocity);

    const positionBeforeCoast = animator.views().get(2)?.position ?? 0;
    driver.advance(16);
    const positionAfterCoast = animator.views().get(2)?.position ?? 0;
    const velocityBeforeReverse = animator.diagnostics().velocities.get(2) ?? 0;
    expect(positionAfterCoast).toBeGreaterThan(positionBeforeCoast);
    expect(velocityBeforeReverse).toBeGreaterThan(0);

    animator.noteInput("keyboard", -1);
    scroll(["B", "C", "D"], -1);
    const brakingVelocity = animator.diagnostics().velocities.get(2) ?? 0;
    expect(brakingVelocity).toBeGreaterThan(0);
    expect(brakingVelocity).toBeLessThan(velocityBeforeReverse);
    expect(animator.diagnostics().lastVelocityImpulses.get(2)).toBeLessThan(0);
  });

  it("ignores expired or direction-mismatched input intent", () => {
    const driver = new FakeAnimationDriver();
    const animator = new LineScrollAnimator(() => undefined, driver);
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 10, 2], [2, 1, 2]],
      ["grid_line", [2, 0, 0, [["A"]], false], [2, 1, 0, [["B"]], false]],
      ["win_pos", [2, 1000, 0, 0, 1, 2]],
      ["flush", []],
    ]);
    animator.synchronize(state.snapshot(), [], resolveGridLayouts(state.snapshot()));
    animator.noteInput("wheel", -1, 2);
    driver.advance(300);
    const events = [
      ["grid_line", [2, 0, 0, [["B"]], false], [2, 1, 0, [["C"]], false]],
      ["win_viewport", [2, 1000, 1, 3, 2, 0, 10, 1]],
      ["flush", []],
    ];
    state.applyRedraw(events);
    animator.synchronize(state.snapshot(), events, resolveGridLayouts(state.snapshot()));

    expect(animator.diagnostics().velocities.get(2)).toBe(0);
    expect(animator.diagnostics().lastInputSources.size).toBe(0);
  });

  it("snaps all retained motion for reduced-motion users", () => {
    const driver = new FakeAnimationDriver();
    let frames = 0;
    const animator = new LineScrollAnimator(() => {
      frames += 1;
    }, driver);
    const state = new NvimGridState();
    state.applyRedraw([
      ["grid_resize", [1, 10, 3], [2, 1, 2]],
      ["grid_line", [2, 0, 0, [["A"]], false], [2, 1, 0, [["B"]], false]],
      ["win_pos", [2, 1000, 0, 0, 1, 2]],
      ["flush", []],
    ]);
    animator.synchronize(state.snapshot(), [], resolveGridLayouts(state.snapshot()));
    const events = [
      ["grid_line", [2, 0, 0, [["B"]], false], [2, 1, 0, [["C"]], false]],
      ["win_viewport", [2, 1000, 1, 3, 2, 0, 10, 1]],
      ["flush", []],
    ];
    state.applyRedraw(events);
    animator.synchronize(state.snapshot(), events, resolveGridLayouts(state.snapshot()));
    expect(animator.views().size).toBe(1);

    animator.setReducedMotion(true);

    expect(animator.views().size).toBe(0);
    expect(animator.viewportOffsetRows(2)).toBe(-0);
    const snappedFrames = frames;
    animator.setReducedMotion(false);
    expect(frames).toBe(snappedFrames + 1);
    expect(animator.diagnostics().reducedMotion).toBe(false);
  });
});
