/** Resolve only the initial touch intent. Keep the chosen axis until release.
 * A second flick during the previous snap has a wider diagonal tolerance. */
export function reelAxis(dx: number, dy: number, continuing: boolean): "pending" | "page" | "scroll" {
  const x = Math.abs(dx);
  const y = Math.abs(dy);
  if (Math.max(x, y) < 9) return "pending";
  if (x >= 8 && y <= x * (continuing ? 1.65 : 1.2)) return "page";
  return y < (continuing ? 26 : 15) ? "pending" : "scroll";
}
