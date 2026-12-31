// Samples and velocities use the same coordinate system as the moving surface.
// Ignore a duplicate release point, but let a deliberate pause stop a flick.
export function dragVelocity(time: number, position = 0) {
  let speed = 0;
  return {
    sample(next: number, now: number) {
      if (now - time < 8) return;
      speed = (next - position) / (now - time);
      position = next;
      time = now;
    },
    at(now: number) {
      return now - time > 90 ? 0 : speed;
    },
  };
}

// Signed distance and velocity must agree to carry speed into the snap.
// Slopes in [0, 3] keep the cubic monotone. A keyboard or button turn
// has no release velocity and retains its original cubic ease-out.
export function releaseSlope(distance: number, duration: number, velocity?: number) {
  if (velocity === undefined) return 3;
  return distance ? Math.min(3, Math.max(0, velocity * duration / distance)) : 0;
}

export function releaseProgress(t: number, slope: number) {
  return t * t * (3 - 2 * t) + slope * t * (1 - t) ** 2;
}

// Equally spaced time controls give Web Animations the same position curve.
export function releaseEasing(distance: number, duration: number, velocity: number) {
  return `cubic-bezier(${1 / 3},${releaseSlope(distance, duration, velocity) / 3},${2 / 3},1)`;
}
