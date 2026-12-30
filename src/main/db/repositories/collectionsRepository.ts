import type { AppDatabase } from "../database.js";
import type { FavoriteWork } from "../../../shared/types.js";

export interface CollectionSummary {
  id: number;
  name: string;
  workIds: string[];
}

interface CollectionRow {
  id: number;
  name: string;
}

interface CollectionItemRow {
  collection_id: number;
  work_stable_id: string;
}

export class CollectionsRepository {
  constructor(private readonly db: AppDatabase) {}

  listFavorites(): FavoriteWork[] {
    const rows = this.db.prepare(`
      SELECT work_stable_id AS id, remote_summary_json AS summary
      FROM work_favorites ORDER BY rowid DESC
    `).all() as Array<{ id: string; summary: string | null }>;
    return rows.map(({ id, summary }) => ({ id, remote: summary ? JSON.parse(summary) : null }));
  }

  setFavorite({ id, remote }: FavoriteWork, liked: boolean): void {
    if (!id.trim() || typeof liked !== "boolean") throw new Error("收藏参数无效。");
    if (!liked) {
      this.db.prepare("DELETE FROM work_favorites WHERE work_stable_id = ?").run(id);
      return;
    }
    this.db.prepare("INSERT OR IGNORE INTO work_favorites (work_stable_id, remote_summary_json) VALUES (?, ?)")
      .run(id, remote ? JSON.stringify(remote) : null);
  }

  list(): CollectionSummary[] {
    const collections = this.db
      .prepare("SELECT id, name FROM collections ORDER BY id ASC")
      .all() as CollectionRow[];
    if (collections.length === 0) return [];

    const ids = collections.map((collection) => collection.id);
    const placeholders = ids.map(() => "?").join(",");
    const itemRows = this.db
      .prepare(
        `
        SELECT collection_id, work_stable_id
        FROM collection_items
        WHERE collection_id IN (${placeholders})
        ORDER BY added_at DESC, work_stable_id
      `,
      )
      .all(...ids) as CollectionItemRow[];

    const workIdsByCollectionId = new Map<number, string[]>();
    for (const row of itemRows) {
      const workIds = workIdsByCollectionId.get(row.collection_id) ?? [];
      workIds.push(row.work_stable_id);
      workIdsByCollectionId.set(row.collection_id, workIds);
    }

    return collections.map((collection) => ({
      id: collection.id,
      name: collection.name,
      workIds: workIdsByCollectionId.get(collection.id) ?? [],
    }));
  }

  listWorkIds(collectionId: number): string[] {
    return (
      this.db
        .prepare(
          `
          SELECT work_stable_id
          FROM collection_items
          WHERE collection_id = ?
          ORDER BY added_at DESC, work_stable_id
        `,
        )
        .all(collectionId) as Array<{ work_stable_id: string }>
    ).map((row) => row.work_stable_id);
  }

  create(name: string): CollectionSummary {
    const normalizedName = normalizeName(name);
    const now = new Date().toISOString();
    const result = this.db
      .prepare("INSERT INTO collections (name, created_at, updated_at) VALUES (?, ?, ?)")
      .run(normalizedName, now, now);
    return { id: Number(result.lastInsertRowid), name: normalizedName, workIds: [] };
  }

  rename(collectionId: number, name: string): void {
    const result = this.db
      .prepare("UPDATE collections SET name = ?, updated_at = ? WHERE id = ?")
      .run(normalizeName(name), new Date().toISOString(), collectionId);
    if (!result.changes) throw new Error("该列表已不存在，请刷新列表。");
  }

  delete(collectionId: number): void {
    const result = this.db.prepare("DELETE FROM collections WHERE id = ?").run(collectionId);
    if (!result.changes) throw new Error("该列表已不存在，请刷新列表。");
  }

  addWork(collectionId: number, workId: string): boolean {
    const now = new Date().toISOString();
    const write = this.db.transaction(() => {
      const result = this.db
        .prepare(
          `
          INSERT OR IGNORE INTO collection_items (collection_id, work_stable_id, added_at)
          VALUES (?, ?, ?)
        `,
        )
        .run(collectionId, workId, now);
      if (!result.changes) return false;
      this.db.prepare("UPDATE collections SET updated_at = ? WHERE id = ?").run(now, collectionId);
      return true;
    });
    return write();
  }

  removeWork(collectionId: number, workId: string): void {
    const write = this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM collection_items WHERE collection_id = ? AND work_stable_id = ?")
        .run(collectionId, workId);
      this.db.prepare("UPDATE collections SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), collectionId);
    });
    write();
  }
}

function normalizeName(name: string): string {
  const normalized = name.trim();
  if (!normalized) {
    throw new Error("列表名称不能为空。");
  }
  return normalized;
}
