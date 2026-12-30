export function parseTimestampToMs(input: string): number {
  const normalized = input.trim().replace(",", ".");
  const parts = normalized.split(":");

  if (parts.length === 3) {
    const [hours, minutes, seconds] = parts;
    return toMs(Number(hours), Number(minutes), Number(seconds));
  }

  if (parts.length === 2) {
    const [minutes, seconds] = parts;
    return toMs(0, Number(minutes), Number(seconds));
  }

  throw new Error(`Invalid subtitle timestamp: ${input}`);
}

function toMs(hours: number, minutes: number, seconds: number): number {
  return Math.round(((hours * 60 + minutes) * 60 + seconds) * 1000);
}
