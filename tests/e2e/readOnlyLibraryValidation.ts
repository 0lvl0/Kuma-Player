import path from "node:path";

export function resolveValidationRoots(libraryRoot: string, samplePathsConfig: string | undefined): string[] {
  const root = path.resolve(libraryRoot);
  const samplePaths = (samplePathsConfig ?? "")
    .split(",")
    .map((samplePath) => samplePath.trim())
    .filter(Boolean);

  if (samplePaths.length === 0) return [root];

  return samplePaths.map((samplePath) => {
    const resolved = path.resolve(root, samplePath);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error(`READ_ONLY_LIBRARY_SAMPLE_PATHS entries must stay inside the library root: ${samplePath}`);
    }
    return resolved;
  });
}
