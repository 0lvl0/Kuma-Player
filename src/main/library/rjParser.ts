export function extractRjCode(input: string): string | null {
  const match = input.match(/RJ\d+/i);
  return match ? match[0].toUpperCase() : null;
}
