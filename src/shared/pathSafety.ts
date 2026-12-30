import path from "node:path";

export function assertOutputOutsideLibrary(libraryRoot: string, outputPath: string): void {
  const relative = path.relative(path.resolve(libraryRoot), path.resolve(outputPath));
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    throw new Error(`Refusing to write inside read-only library root: ${outputPath}`);
  }
}
