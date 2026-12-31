import type { LibrarySubtitleItem } from "../../shared/types.js";

/**
 * 查找与音频文件匹配的字幕文件。
 * 策略优先级：
 * 1. 同目录下完全同名（忽略扩展名）
 * 2. 同目录下 track number 匹配（01.mp3 ↔ 01.lrc）
 * 3. 同目录下部分名包含，排除轨号冲突
 * 4. 任意目录下文件名相同
 */
export function findMatchingSubtitle(
  audioRelativePath: string,
  subtitleFiles: LibrarySubtitleItem[],
): LibrarySubtitleItem | undefined {
  const normalize = (p: string) => p.replace(/\\/g, "/");
  const audioPath = normalize(audioRelativePath);
  const audioDir = audioPath.substring(0, audioPath.lastIndexOf("/"));
  const audioName = audioPath.substring(audioPath.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");

  // 策略1: 同目录下完全同名（忽略扩展名）
  const exactMatch = subtitleFiles.find((sub) => {
    const subPath = normalize(sub.relativePath);
    const subDir = subPath.substring(0, subPath.lastIndexOf("/"));
    const subName = subPath.substring(subPath.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
    return subDir === audioDir && subName === audioName;
  });
  if (exactMatch) return exactMatch;

  // 策略2: 同目录下 track number 匹配
  const audioTrackNum = extractTrackNumber(audioName);
  if (audioTrackNum !== null) {
    const trackMatch = subtitleFiles.find((sub) => {
      const subPath = normalize(sub.relativePath);
      const subDir = subPath.substring(0, subPath.lastIndexOf("/"));
      if (subDir !== audioDir) return false;
      const subName = subPath.substring(subPath.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
      return extractTrackNumber(subName) === audioTrackNum;
    });
    if (trackMatch) return trackMatch;
  }

  // 策略3: 同目录下部分名包含
  const partialMatch = subtitleFiles.find((sub) => {
    const subPath = normalize(sub.relativePath);
    const subDir = subPath.substring(0, subPath.lastIndexOf("/"));
    const subName = subPath.substring(subPath.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
    return subDir === audioDir && (subName.includes(audioName) || audioName.includes(subName))
      && (audioTrackNum === null || extractTrackNumber(subName) === null);
  });
  if (partialMatch) return partialMatch;

  // 策略4: 任意目录下文件名相同
  const nameOnlyMatch = subtitleFiles.find((sub) => {
    const subPath = normalize(sub.relativePath);
    const subName = subPath.substring(subPath.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
    return subName === audioName;
  });
  return nameOnlyMatch;
}

/**
 * 提取文件名中的 track number。支持格式：01、1、001、Track01 等
 */
function extractTrackNumber(name: string): number | null {
  // 匹配开头的数字（可能有前缀如 Track、T）
  const match = /^(?:Track\s*)?(?:T\s*)?0*(\d+)/i.exec(name);
  if (match) return parseInt(match[1], 10);
  return null;
}
