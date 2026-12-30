import type { VoiceComicDlsiteTag } from "../../shared/voiceComics.js";
import type { AppDatabase } from "../db/database.js";

const maxBytes = 256 * 1024;
const cacheTimeMs = 30 * 24 * 60 * 60 * 1000;
const codePattern = /^(?:RJ|BJ|VJ)\d{6,9}$/;

function record(input: unknown): Record<string, unknown> | undefined {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
}

function label(input: unknown): string | undefined {
  if (typeof input !== "string") return;
  const text = input.trim();
  return text && text.length <= 256 ? text : undefined;
}

function parse(input: unknown, code: string): VoiceComicDlsiteTag[] | null {
  if (!Array.isArray(input)) return null;
  const product = input.map(record).find(item => {
    if (!item) return false;
    const ids = [item.product_id, item.workno].filter(id => id !== undefined && id !== null);
    return ids.length > 0 && ids.every(id => id === code);
  });
  if (!Array.isArray(product?.genres)) return null;
  const localized = new Map<unknown, string>();
  if (Array.isArray(product.genres_replaced)) {
    for (const value of product.genres_replaced) {
      const genre = record(value);
      const text = label(genre?.name);
      if (genre && text && (typeof genre.id === "number" || typeof genre.id === "string")) localized.set(genre.id, text);
    }
  }
  const translations = new Map<string, string>();
  for (const value of product.genres) {
    const genre = record(value);
    const original = label(genre?.name_base) ?? label(genre?.name);
    const chinese = localized.get(genre?.id) ?? label(genre?.name);
    if (original && chinese) translations.set(original, chinese);
  }
  return [...translations].map(([original, label]) => ({ original, label }));
}

export class VoiceComicDlsiteTags {
  private readonly pending = new Map<string, Promise<VoiceComicDlsiteTag[]>>();

  constructor(private readonly db: AppDatabase, private readonly fetchImpl: typeof fetch = fetch) {
    db.exec(`CREATE TABLE IF NOT EXISTS voice_comic_dlsite_tags (
      code TEXT PRIMARY KEY, tags_json TEXT NOT NULL, fetched_at INTEGER NOT NULL
    )`);
  }

  async get(code: unknown): Promise<VoiceComicDlsiteTag[]> {
    if (typeof code !== "string" || !codePattern.test(code)) return [];
    const current = this.pending.get(code);
    if (current) return current;
    const row = this.db.prepare("SELECT tags_json, fetched_at FROM voice_comic_dlsite_tags WHERE code = ?")
      .get(code) as { tags_json: string; fetched_at: number } | undefined;
    const saved = row ? JSON.parse(row.tags_json) as VoiceComicDlsiteTag[] : [];
    if (row && Date.now() - row.fetched_at < cacheTimeMs) return saved;
    const request = this.fetchTags(code).then(tags => {
      if (!tags) return saved;
      this.db.prepare(`INSERT INTO voice_comic_dlsite_tags (code, tags_json, fetched_at) VALUES (?, ?, ?)
        ON CONFLICT(code) DO UPDATE SET tags_json=excluded.tags_json, fetched_at=excluded.fetched_at`)
        .run(code, JSON.stringify(tags), Date.now());
      return tags;
    }).catch(() => saved).finally(() => this.pending.delete(code));
    this.pending.set(code, request);
    return request;
  }

  private async fetchTags(code: string): Promise<VoiceComicDlsiteTag[] | null> {
    const url = new URL("https://www.dlsite.com/maniax/api/=/product.json");
    url.search = new URLSearchParams({ workno: code, locale: "zh_CN" }).toString();
    const response = await this.fetchImpl(url, {
      headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const reader = response.body.getReader();
    let length = 0;
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const result = await reader.read();
        if (result.done) break;
        length += result.value.byteLength;
        if (length > maxBytes) return null;
        chunks.push(result.value);
      }
      return parse(JSON.parse(Buffer.concat(chunks).toString("utf8")), code);
    } finally { await reader.cancel().catch(() => {}); }
  }
}
