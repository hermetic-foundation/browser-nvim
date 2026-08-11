export interface SpringState {
  readonly position: number;
  readonly velocity: number;
}

/** Advances a critically damped spring toward a fixed target. */
export function advanceCriticalSpring(
  state: SpringState,
  target: number,
  deltaSeconds: number,
  durationMilliseconds: number,
): SpringState {
  if (durationMilliseconds <= 0 || deltaSeconds <= 0) {
    return durationMilliseconds <= 0 ? { position: target, velocity: 0 } : state;
  }

  const omega = 4 / (durationMilliseconds / 1_000);
  const displacement = state.position - target;
  const coefficient = state.velocity + omega * displacement;
  const decay = Math.exp(-omega * deltaSeconds);
  return {
    position: target + (displacement + coefficient * deltaSeconds) * decay,
    velocity: (state.velocity - omega * coefficient * deltaSeconds) * decay,
  };
}
