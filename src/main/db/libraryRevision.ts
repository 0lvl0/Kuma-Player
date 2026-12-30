import type { AppDatabase } from "./database.js";

/**
 * 读取由数据库触发器维护的修订号（见 schema.ts 的 library_revision）。
 * 任何对 works / media_files / playback_positions / library_roots 的写入都会递增，
 * 读取方可用它判断缓存的快照是否过期。
 */
export function readLibraryRevision(db: AppDatabase): number {
  try {
    const row = db
      .prepare("SELECT revision FROM library_revision WHERE id = 1")
      .get() as { revision: number } | undefined;
    return row?.revision ?? 0;
  } catch {
    // 触发器等基础设施尚未迁移（如旧测试夹具）时不缓存。
    return -1;
  }
}
