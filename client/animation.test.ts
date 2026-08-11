import { describe, expect, it } from "vitest";

import { advanceCriticalSpring } from "./animation";

describe("critical spring", () => {
  it("converges without overshooting from rest", () => {
    let state = { position: 0, velocity: 0 };
    const positions: number[] = [];
    for (let frame = 0; frame < 90; frame += 1) {
      state = advanceCriticalSpring(state, -4, 1 / 60, 300);
      positions.push(state.position);
    }

    expect(positions[0]).toBeLessThan(0);
    expect(positions.every((position) => position >= -4)).toBe(true);
    expect(state.position).toBeCloseTo(-4, 4);
    expect(state.velocity).toBeCloseTo(0, 4);
  });

  it("preserves velocity while retargeting and supports immediate motion disablement", () => {
    const moving = advanceCriticalSpring({ position: 0, velocity: -8 }, -2, 1 / 60, 300);
    const reversed = advanceCriticalSpring({ position: 0, velocity: moving.velocity }, 2, 1 / 60, 300);

    expect(moving.velocity).toBeLessThan(0);
    expect(reversed.position).toBeLessThan(0);
    expect(advanceCriticalSpring(moving, 3, 1, 0)).toEqual({ position: 3, velocity: 0 });
  });
});
