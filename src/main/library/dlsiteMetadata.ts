import fs from "node:fs/promises";
import path from "node:path";

export interface DlsiteMetadata {
  title: string | null;
  circle: string | null;
  voiceActors: string[];
  genres: string[];
  coverImageUrl: string | null;
}

export function buildDlsiteApiUrl(rjCode: string): string {
  const normalized = rjCode.toUpperCase();
  return `https://www.dlsite.com/maniax/api/=/product.json?workno=${normalized}`;
}

export function parseDlsiteApiResponse(
  response: unknown,
  _rjCode: string,
): DlsiteMetadata | null {
  if (!Array.isArray(response) || response.length === 0) return null;

  const item = response[0] as Record<string, unknown>;

  return {
    title: typeof item.work_name === "string" ? item.work_name : null,
    circle: typeof item.maker === "string" ? item.maker : null,
    voiceActors: Array.isArray(item.voiceactors)
      ? (item.voiceactors as unknown[]).filter((v): v is string => typeof v === "string")
      : [],
    genres: Array.isArray(item.genre)
      ? (item.genre as unknown[]).filter((v): v is string => typeof v === "string")
      : [],
    coverImageUrl: typeof item.work_image === "string" ? buildCoverImageUrl(item.work_image) : null,
  };
}

function buildCoverImageUrl(imagePath: string): string {
  const cleanPath = imagePath.trim();
  return `https://img.dlsite.jp/modpub/images2/work/doujin/${cleanPath}`;
}

export async function fetchDlsiteMetadata(rjCode: string): Promise<DlsiteMetadata | null> {
  const url = buildDlsiteApiUrl(rjCode);

  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": "LocalVoiceLibrary/0.1",
        "Accept": "application/json",
      },
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) return null;

    const data: unknown = await response.json();
    return parseDlsiteApiResponse(data, rjCode);
  } catch {
    return null;
  }
}

export async function downloadCoverImage(
  imageUrl: string,
  destDir: string,
  rjCode: string,
): Promise<string | null> {
  try {
    const response = await fetch(imageUrl, {
      headers: { "User-Agent": "LocalVoiceLibrary/0.1" },
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) return null;

    const buffer = Buffer.from(await response.arrayBuffer());
    const ext = path.extname(new URL(imageUrl).pathname) || ".jpg";
    const fileName = `${rjCode}${ext}`;
    const destPath = path.join(destDir, fileName);

    await fs.writeFile(destPath, buffer);
    return destPath;
  } catch {
    return null;
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
