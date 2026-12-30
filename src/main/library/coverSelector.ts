import path from "node:path";

export interface CoverCandidate {
  path: string;
  relativePath: string;
  sizeBytes: number;
}

const coverNamePattern = /(cover|folder|main|package|jacket)/i;

export function selectCoverPath(candidates: CoverCandidate[]): string | null {
  if (candidates.length === 0) return null;

  const namedCover = candidates.find((candidate) => coverNamePattern.test(path.basename(candidate.path)));
  if (namedCover) return namedCover.path;

  // relativePath 在应用内统一使用 POSIX 风格分隔符（见 workIdentity），
  // 也兼容 Windows 扫描时的反斜杠，避免把 "images/huge.png" 误判为根目录图片。
  const rootLevel = candidates.find((candidate) => !/[\\/]/.test(candidate.relativePath));
  if (rootLevel) return rootLevel.path;

  return [...candidates].sort((a, b) => b.sizeBytes - a.sizeBytes)[0].path;
}
