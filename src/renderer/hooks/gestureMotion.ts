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

// A wide pane can have nearly a full screen left to travel. Carry the
// release speed into the turn, ending with zero velocity and acceleration.
export function detailCurve(distance: number, speed?: number) {
  const duration = speed === undefined ? Math.min(460, 280 + distance * .2) : Math.min(560, 250 + distance * .36);
  const slope = distance > 0 ? Math.min(4, Math.max(0, (speed ?? 0) * duration / distance)) : 0;
  const remaining = (t: number) => (1 - t) ** 4 * (1 + (4 - slope) * t);
  const velocity = (t: number) => (1 - t) ** 3 * (slope + 5 * (4 - slope) * t);
  return {
    duration, remaining,
    // Web Animations interpolates cubic curves on the WebView's own clock.
    // Match position and velocity at each join. Cubic Hermite error scales
    // with interval length to the fourth power, independent of frame rate.
    keyframes() {
      const parts = Math.max(1, Math.ceil((distance / .25) ** .25));
      return Array.from({ length: parts + 1 }, (_, index) => {
        const t = index / parts;
        if (index === parts) return { progress: 1, easing: "linear" };
        const next = (index + 1) / parts;
        const span = 3 * parts * (remaining(t) - remaining(next));
        const y1 = Math.min(1, velocity(t) / span);
        const y2 = Math.max(0, 1 - velocity(next) / span);
        return { progress: 1 - remaining(t), easing: `cubic-bezier(${1 / 3},${y1},${2 / 3},${y2})` };
      });
    },
  };
}
