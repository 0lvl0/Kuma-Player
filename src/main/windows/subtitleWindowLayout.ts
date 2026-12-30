export interface WindowRectangle {
  height: number;
  width: number;
  x: number;
  y: number;
}

const horizontalScreenMargin = 40;
const bottomScreenMargin = 60;

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum);
}

export function hasVisibleSubtitleText(text: string): boolean {
  return text.split(/\r?\n/).some((line) => line.trim().length > 0);
}

export function parseSubtitleWindowSize(value: unknown): { height: number; width: number } | null {
  if (!value || typeof value !== "object") return null;
  const { height, width } = value as { height?: unknown; width?: unknown };
  if (
    typeof height !== "number"
    || typeof width !== "number"
    || !Number.isFinite(height)
    || !Number.isFinite(width)
    || height <= 0
    || width <= 0
  ) {
    return null;
  }

  return {
    height: Math.ceil(height),
    width: Math.ceil(width),
  };
}

export function initialSubtitleWindowBounds(workArea: WindowRectangle): WindowRectangle {
  const width = 1;
  const height = 1;
  return {
    width,
    height,
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + workArea.height - bottomScreenMargin - height),
  };
}

/**
 * Keeps the lyric pill anchored to its current horizontal centre and bottom edge
 * while its renderer reports a new intrinsic content size.
 */
export function fitSubtitleWindowBounds(
  currentBounds: WindowRectangle,
  requestedSize: Pick<WindowRectangle, "height" | "width">,
  workArea: WindowRectangle,
): WindowRectangle {
  const maximumWidth = Math.max(1, workArea.width - horizontalScreenMargin * 2);
  const maximumHeight = Math.max(1, workArea.height - horizontalScreenMargin * 2);
  const width = clamp(Math.round(requestedSize.width), 1, maximumWidth);
  const height = clamp(Math.round(requestedSize.height), 1, maximumHeight);
  const centreX = currentBounds.x + currentBounds.width / 2;
  const bottomY = currentBounds.y + currentBounds.height;
  const maximumX = workArea.x + workArea.width - width;
  const maximumY = workArea.y + workArea.height - height;

  return {
    width,
    height,
    x: clamp(Math.round(centreX - width / 2), workArea.x, maximumX),
    y: clamp(Math.round(bottomY - height), workArea.y, maximumY),
  };
}
