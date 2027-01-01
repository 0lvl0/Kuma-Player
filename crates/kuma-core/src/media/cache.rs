//! Bounded LRU block store. The cache never stores a source URL or credential.
//! SQLite transactions make data, byte counts and completeness agree after a crash.
use axum::body::Bytes;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

pub const BLOCK: u64 = 2 * 1024 * 1024;
pub const GIB: u64 = 1024 * 1024 * 1024;
pub const LIMIT: &str = "mediaCache.maxBytes";
const CACHE_FILES: [&str; 4] = [
    "media.sqlite-wal",
    "media.sqlite-shm",
    "media.sqlite-journal",
    "media.sqlite",
];

// Quarantined databases aren't playable blocks. Never prune them on open or
// on a limit change. Explicit cleanup accepts only our own exact layout.
fn recovery_bytes(dir: &Path, remove: bool) -> std::io::Result<u64> {
    if !fs::symlink_metadata(dir)?.is_dir() {
        return Err(std::io::Error::other("缓存目录已变更。"));
    }
    let mut total = 0u64;
    'copies: for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|s| s.strip_prefix("recovery-")) else {
            continue;
        };
        if !uuid::Uuid::parse_str(id).is_ok_and(|v| v.to_string() == id)
            || !entry.file_type()?.is_dir()
        {
            continue;
        }
        let mut files = Vec::new();
        for item in fs::read_dir(entry.path())? {
            let item = item?;
            if !item.file_type()?.is_file()
                || !CACHE_FILES.iter().any(|name| item.file_name() == *name)
            {
                continue 'copies;
            }
            files.push(item.path());
        }
        if !files.iter().any(|p| p.ends_with("media.sqlite")) {
            continue;
        }
        for file in files {
            if remove {
                fs::remove_file(file)?;
            } else {
                total = total.saturating_add(fs::symlink_metadata(file)?.len());
            }
        }
        if remove {
            fs::remove_dir(entry.path())?;
        }
    }
    Ok(total)
}

#[derive(PartialEq)]
pub(super) enum FirstBlock {
    Cached,
    Missing,
    NoSpace,
}

#[derive(Clone)]
pub struct Block {
    pub total: u64,
    pub mime: String,
    pub tag: String,
    pub bytes: Bytes,
}

// A proxy can return a successful HTTP status with a login page or API
// error. Keep opaque and mislabelled binary streams eligible for playback.
pub(super) fn error_document(mime: &str) -> bool {
    let kind = mime.split(';').next().unwrap_or_default().trim();
    [
        "text/html",
        "application/xhtml+xml",
        "application/json",
        "application/problem+json",
    ]
    .iter()
    .any(|value| kind.eq_ignore_ascii_case(value))
}

impl Block {
    fn valid(&self, part: u64) -> bool {
        let left = self.total.saturating_sub(part.saturating_mul(BLOCK));
        left > 0 && self.bytes.len() as u64 == left.min(BLOCK) && !error_document(&self.mime)
    }
}

pub struct Cache {
    dir: Arc<PathBuf>,
    db: Arc<Mutex<Option<Connection>>>,
    epoch: Arc<AtomicU64>,
}
fn used(db: &Connection) -> rusqlite::Result<u64> {
    db.prepare_cached("SELECT bytes FROM cache_usage WHERE id=1")?
        .query_row([], |r| r.get(0))
}
fn evict(db: &Connection, limit: u64, inserted: Option<&str>) -> rusqlite::Result<bool> {
    let mut size = used(db)?;
    let mut lost_complete = false;
    while size > limit {
        let (id, part, len): (String, u64, u64) = db
            .prepare_cached("SELECT id,part,size FROM block_access ORDER BY touched,rowid LIMIT 1")?
            .query_row([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        // put compares its own key before and after the whole transaction.
        // An oversized file can appear complete just before it evicts itself.
        if !lost_complete && inserted.is_some_and(|key| key != id) {
            lost_complete = complete(db, &id)?;
        }
        if db
            .prepare_cached("DELETE FROM blocks WHERE id=?1 AND part=?2")?
            .execute(params![id, part])?
            == 0
        {
            return Err(rusqlite::Error::QueryReturnedNoRows);
        }
        size = size.saturating_sub(len);
    }
    Ok(lost_complete)
}
fn complete(db: &Connection, key: &str) -> rusqlite::Result<bool> {
    db.prepare_cached("SELECT EXISTS(SELECT 1 FROM media_usage WHERE id=? AND bytes=total)")?
        .query_row([key], |r| r.get(0))
}
// Legacy HTTP 200 documents could appear complete in the byte counters.
// Check only the first block's metadata on a positive index hit. Avoid
// copying the payload or promoting speculative reads in the LRU.
fn playable_intro(db: &Connection, key: &str, mime: Option<String>) -> bool {
    let Some(mime) = mime else { return false };
    if !error_document(&mime) {
        return true;
    }
    // Let a valid prefetch replace the bad row. Even a read-only cache
    // should report the miss and keep checking the rest of the batch.
    let _ = db.execute(
        "DELETE FROM blocks WHERE id=? AND part=0 AND mime=?",
        params![key, mime],
    );
    false
}

impl Cache {
    pub fn new(dir: &Path) -> Self {
        Self {
            dir: Arc::new(dir.to_owned()),
            db: Arc::new(Mutex::new(None)),
            epoch: Arc::new(AtomicU64::new(0)),
        }
    }

    fn database(path: &Path) -> rusqlite::Result<Connection> {
        let mut db = Connection::open(path)?;
        db.execute_batch("PRAGMA auto_vacuum=FULL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
          CREATE TABLE IF NOT EXISTS blocks(
           id TEXT NOT NULL, part INTEGER NOT NULL, total INTEGER NOT NULL, mime TEXT NOT NULL, tag TEXT NOT NULL,
           touched INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(id,part)
          ); CREATE TABLE IF NOT EXISTS block_access(
             id TEXT NOT NULL, part INTEGER NOT NULL, size INTEGER NOT NULL, total INTEGER NOT NULL, touched INTEGER NOT NULL,
             PRIMARY KEY(id,part)
          );
          CREATE INDEX IF NOT EXISTS block_access_lru ON block_access(touched);
          CREATE TRIGGER IF NOT EXISTS blocks_delete AFTER DELETE ON blocks BEGIN
            DELETE FROM block_access WHERE id=old.id AND part=old.part;
          END;")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version: u32 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        // The Build 1 cache is disposable, but a valid offline copy may be the only
        // playable version while travelling. Index existing blobs once, in-place.
        if version == 0 {
            tx.execute_batch("
                INSERT OR IGNORE INTO block_access SELECT id,part,length(bytes),total,touched*1000 FROM blocks;
                DROP INDEX IF EXISTS blocks_lru;")?;
        }
        if version < 2 {
            // Seed once from the small index. Maintain both counters in the same
            // transaction as each block, including corrupt-block removal. Explicitly
            // delete a replaced index row since SQLite REPLACE can skip delete triggers.
            tx.execute_batch("
                CREATE TABLE media_usage(
                    id TEXT PRIMARY KEY, bytes INTEGER NOT NULL CHECK(bytes>=0), total INTEGER NOT NULL
                ) WITHOUT ROWID;
                INSERT INTO media_usage SELECT id,SUM(size),MAX(total) FROM block_access GROUP BY id;
                CREATE TABLE cache_usage(
                    id INTEGER PRIMARY KEY CHECK(id=1), bytes INTEGER NOT NULL CHECK(bytes>=0)
                );
                INSERT INTO cache_usage SELECT 1,COALESCE(SUM(bytes),0) FROM media_usage;
                DROP TRIGGER IF EXISTS blocks_insert;
                CREATE TRIGGER blocks_insert AFTER INSERT ON blocks BEGIN
                    DELETE FROM block_access WHERE id=new.id AND part=new.part;
                    INSERT INTO block_access(id,part,size,total,touched)
                    VALUES(new.id,new.part,length(new.bytes),new.total,new.touched);
                END;
                CREATE TRIGGER access_insert AFTER INSERT ON block_access BEGIN
                    INSERT INTO media_usage(id,bytes,total) VALUES(new.id,new.size,new.total)
                    ON CONFLICT(id) DO UPDATE SET bytes=bytes+new.size;
                    UPDATE cache_usage SET bytes=bytes+new.size WHERE id=1;
                END;
                CREATE TRIGGER access_delete AFTER DELETE ON block_access BEGIN
                    UPDATE media_usage SET bytes=bytes-old.size WHERE id=old.id;
                    DELETE FROM media_usage WHERE id=old.id AND bytes=0;
                    UPDATE cache_usage SET bytes=bytes-old.size WHERE id=1;
                END;
                PRAGMA user_version=2;")?;
        }
        tx.commit()?;
        Ok(db)
    }

    fn connect(dir: &Path) -> Result<Connection, String> {
        const UNAVAILABLE: &str = "媒体缓存目录不可用，请检查可用空间和目录权限。";
        fs::create_dir_all(dir).map_err(|_| UNAVAILABLE)?;
        if !fs::symlink_metadata(dir).is_ok_and(|d| d.is_dir()) {
            return Err(UNAVAILABLE.into());
        }
        for file in CACHE_FILES {
            match fs::symlink_metadata(dir.join(file)) {
                Ok(m) if m.is_file() => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                _ => return Err(UNAVAILABLE.into()),
            }
        }
        let main = dir.join("media.sqlite");
        match Self::database(&main) {
            Ok(db) => Ok(db),
            Err(e)
                if matches!(
                    e.sqlite_error_code(),
                    Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
                ) =>
            {
                // Preserve the old bytes. Only private disposable cache files
                // are moved, never the catalog, preferences or user media.
                let saved = dir.join(format!("recovery-{}", uuid::Uuid::new_v4()));
                fs::create_dir(&saved).map_err(|_| UNAVAILABLE)?;
                for file in CACHE_FILES {
                    match fs::rename(dir.join(file), saved.join(file)) {
                        Ok(()) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(_) => return Err(UNAVAILABLE.into()),
                    }
                }
                Self::database(&main).map_err(|_| UNAVAILABLE.to_owned())
            }
            Err(_) => Err(UNAVAILABLE.into()),
        }
    }
    async fn run<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Connection) -> rusqlite::Result<T> + Send + 'static,
    ) -> Result<T, String> {
        let db = self.db.clone();
        let dir = self.dir.clone();
        tokio::task::spawn_blocking(move || {
            let mut db = db.lock().map_err(|_| "缓存繁忙。")?;
            let connection = match db.as_mut() {
                Some(db) => db,
                None => db.insert(Self::connect(&dir)?),
            };
            f(connection).map_err(|e| e.to_string())
        })
        .await
        .map_err(|_| "无法访问媒体缓存。")?
    }
    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }
    pub async fn info(&self, key: String) -> Option<Block> {
        self.run(move |db| {
            db.query_row(
                "SELECT total,mime,tag FROM blocks WHERE id=? LIMIT 1",
                [key],
                |r| {
                    Ok(Block {
                        total: r.get(0)?,
                        mime: r.get(1)?,
                        tag: r.get(2)?,
                        bytes: Bytes::new(),
                    })
                },
            )
            .optional()
        })
        .await
        .ok()
        .flatten()
        .filter(|block| !error_document(&block.mime))
    }
    // A speculative hit should not copy a two-megabyte blob into memory,
    // promote an unplayed file in the LRU, or evict an offline track.
    pub(super) async fn first_block(&self, key: String, limit: u64) -> Result<FirstBlock, String> {
        self.run(move |db| {
            let mime = db
                .prepare_cached(
                    "SELECT b.mime FROM block_access a JOIN blocks b USING(id,part)
                     WHERE a.id=? AND a.part=0 AND a.size=MIN(a.total,?) AND a.size>0",
                )?
                .query_row(params![key, BLOCK], |r| r.get(0))
                .optional()?;
            Ok(if playable_intro(db, &key, mime) {
                FirstBlock::Cached
            } else if used(db)?.saturating_add(BLOCK) <= limit {
                FirstBlock::Missing
            } else {
                FirstBlock::NoSpace
            })
        })
        .await
    }
    pub async fn get(&self, key: String, part: u64) -> Option<Block> {
        self.run(move |db| {
            let block = db
                .query_row(
                    "SELECT total,mime,tag,bytes FROM blocks WHERE id=?1 AND part=?2",
                    params![key, part],
                    |r| {
                        Ok(Block {
                            total: r.get(0)?,
                            mime: r.get(1)?,
                            tag: r.get(2)?,
                            bytes: r.get::<_, Vec<u8>>(3)?.into(),
                        })
                    },
                )
                .optional()?;
            if let Some(b) = &block {
                if !b.valid(part) {
                    db.execute(
                        "DELETE FROM blocks WHERE id=? AND part=?",
                        params![key, part],
                    )?;
                    return Ok(None);
                }
                // A failed LRU write (e.g. low disk space) must never spoil an offline hit.
                let _ = db.execute(
                    "UPDATE block_access SET touched=? WHERE id=? AND part=?",
                    params![chrono::Utc::now().timestamp_micros(), key, part],
                );
            }
            Ok(block)
        })
        .await
        .ok()
        .flatten()
    }
    #[cfg(test)]
    pub async fn put(
        &self,
        key: String,
        part: u64,
        block: Block,
        epoch: u64,
        limit: u64,
    ) -> Result<bool, String> {
        self.commit(key, part, block, epoch, limit, false).await
    }

    pub(super) async fn commit(
        &self,
        key: String,
        part: u64,
        block: Block,
        epoch: u64,
        limit: u64,
        speculative: bool,
    ) -> Result<bool, String> {
        let counter = self.epoch.clone();
        self.run(move |db| {
            if counter.load(Ordering::Acquire) != epoch || !block.valid(part) {
                return Ok(false);
            }
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let was_complete = complete(&tx, &key)?;
            let replaced = tx.query_row(
                "SELECT total!=?1 OR tag!=?2 FROM blocks WHERE id=?3 LIMIT 1",
                params![block.total, block.tag, key], |r| r.get::<_, bool>(0),
            ).optional()?.unwrap_or(false);
            // Another track can fill the remaining space while we fetch.
            if speculative && (replaced || used(&tx)?.saturating_add(block.bytes.len() as u64) > limit) {
                return Ok(false);
            }
            if replaced {
                tx.execute("DELETE FROM blocks WHERE id=?", [&key])?;
            }
            tx.execute(
                "INSERT OR REPLACE INTO blocks(id,part,total,mime,tag,touched,bytes) VALUES(?,?,?,?,?,?,?)",
                params![key, part, block.total, block.mime, block.tag,
                    chrono::Utc::now().timestamp_micros(), block.bytes.as_ref()],
            )?;
            let lost_complete = evict(&tx, limit, Some(&key))?;
            let changed = lost_complete || was_complete != complete(&tx, &key)?;
            tx.commit()?;
            Ok(changed)
        }).await
    }
    pub async fn status(&self, keys: Vec<Option<String>>) -> Result<Value, String> {
        if keys.iter().all(Option::is_none) {
            return Ok(json!([]));
        }
        self.run(move |db| {
            let mut found = vec![];
            let mut lookup = db.prepare_cached(
                "SELECT b.mime FROM media_usage u JOIN blocks b ON b.id=u.id AND b.part=0
                 WHERE u.id=? AND u.bytes=u.total",
            )?;
            for (index, key) in keys.iter().enumerate() {
                if let Some(key) = key {
                    let mime = lookup.query_row([key], |r| r.get(0)).optional()?;
                    if playable_intro(db, key, mime) {
                        found.push(index);
                    }
                }
            }
            Ok(json!(found))
        })
        .await
    }
    pub async fn stats(&self, limit: u64) -> Result<Value, String> {
        let dir = self.dir.clone();
        self.run(move |db| {
            let count: u64 = db.query_row("SELECT COUNT(*) FROM media_usage", [], |r| r.get(0))?;
            let mut stats = json!({"maxBytes":limit,"usedBytes":used(db)?,"entryCount":count});
            if let Ok(bytes) = recovery_bytes(&dir, false) {
                if bytes > 0 {
                    stats["recoveryBytes"] = json!(bytes);
                }
            }
            Ok(stats)
        })
        .await
    }
    pub async fn clear_recovery(&self) -> Result<(), String> {
        let dir = self.dir.clone();
        tokio::task::spawn_blocking(move || recovery_bytes(&dir, true))
            .await
            .ok()
            .and_then(Result::ok)
            .map(|_| ())
            .ok_or_else(|| "临时缓存已清理，隔离的旧缓存未能完整清除。".to_owned())
    }
    pub async fn shrink(&self, limit: u64) -> Result<(), String> {
        let epoch = self.epoch.clone();
        self.run(move |db| {
            let tx = db.transaction()?;
            epoch.fetch_add(1, Ordering::AcqRel);
            if limit == 0 {
                tx.execute("DELETE FROM blocks", [])?;
            } else {
                evict(&tx, limit, None)?;
            }
            tx.commit()?;
            db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(total: u64, part: u64) -> Block {
        Block {
            total,
            mime: "audio/wav".into(),
            tag: "v1".into(),
            bytes: Bytes::from(vec![0; (total - part * BLOCK).min(BLOCK) as usize]),
        }
    }

    #[tokio::test]
    async fn stale_error_documents_are_not_served_as_cached_media() {
        let home = tempfile::tempdir().unwrap();
        let cache = Cache::new(home.path());
        cache
            .run(|db| {
                for key in ["bad", "status", "warm"] {
                    db.execute(
                        "INSERT INTO blocks VALUES (?,0,2,?,'',1,x'7B7D')",
                        [key, "Application/JSON; charset=utf-8"],
                    )?;
                }
                Ok(())
            })
            .await
            .unwrap();
        assert!(cache.info("bad".into()).await.is_none());
        assert!(cache.get("bad".into(), 0).await.is_none());
        cache
            .put("good".into(), 0, sample(4, 0), 0, GIB)
            .await
            .unwrap();
        let keys = vec![Some("status".into()), None, Some("good".into())];
        assert_eq!(cache.status(keys).await.unwrap(), json!([2]));
        assert!(matches!(
            cache.first_block("warm".into(), GIB).await.unwrap(),
            FirstBlock::Missing
        ));
        assert_eq!(cache.stats(GIB).await.unwrap()["usedBytes"], 4);
    }

    #[tokio::test]
    async fn speculative_writes_never_displace_or_invalidate_existing_content() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Cache::new(tmp.path());
        cache
            .put("offline".into(), 0, sample(4, 0), 0, 6)
            .await
            .unwrap();
        assert!(matches!(
            cache.first_block("next".into(), 6).await.unwrap(),
            FirstBlock::NoSpace
        ));
        assert!(matches!(
            cache.first_block("offline".into(), 6).await.unwrap(),
            FirstBlock::Cached
        ));
        cache
            .commit("next".into(), 0, sample(4, 0), 0, 6, true)
            .await
            .unwrap();
        cache
            .commit("offline".into(), 0, sample(6, 0), 0, GIB, true)
            .await
            .unwrap();
        assert_eq!(cache.stats(GIB).await.unwrap()["usedBytes"], 4);
        assert_eq!(cache.get("offline".into(), 0).await.unwrap().total, 4);
        assert!(cache.get("next".into(), 0).await.is_none());
    }

    #[tokio::test]
    async fn eviction_only_notifies_for_visible_completeness_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Cache::new(tmp.path());
        // Four-byte tails from different media continuously displace each other.
        let tail = sample(BLOCK + 4, 1);
        for id in ["a", "b", "c"] {
            assert!(!cache.put(id.into(), 1, tail.clone(), 0, 4).await.unwrap());
        }
        assert!(cache.put("a".into(), 0, sample(4, 0), 0, 4).await.unwrap());
        assert!(!cache.put("a".into(), 0, sample(4, 0), 0, 4).await.unwrap());
        assert!(cache.put("b".into(), 1, tail.clone(), 0, 4).await.unwrap());
        // Completing b and losing its old tail in the same transaction is invisible.
        assert!(!cache
            .put("b".into(), 0, sample(BLOCK + 4, 0), 0, BLOCK)
            .await
            .unwrap());
        assert_eq!(cache.stats(BLOCK).await.unwrap()["usedBytes"], BLOCK);
        assert!(cache.put("b".into(), 1, tail, 0, GIB).await.unwrap());
        assert_eq!(
            cache.status(vec![Some("b".into())]).await.unwrap(),
            json!([0])
        );
    }

    #[tokio::test]
    async fn concurrent_parts_replacements_and_rollbacks_keep_both_counters() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Cache::new(tmp.path());
        let total = BLOCK + 4;
        let (head, tail) = tokio::join!(
            cache.put("track".into(), 0, sample(total, 0), 0, GIB),
            cache.put("track".into(), 1, sample(total, 1), 0, GIB),
        );
        assert_ne!(head.unwrap(), tail.unwrap());
        assert!(!cache
            .put("track".into(), 1, sample(total, 1), 0, GIB)
            .await
            .unwrap());
        // Fail after deleting an old version and inserting the replacement.
        cache
            .run(|db| {
                db.execute_batch(
                    "CREATE TEMP TRIGGER fail_write AFTER INSERT ON block_access WHEN new.size=3
                     BEGIN SELECT RAISE(ABORT,'simulated failure'); END;",
                )
            })
            .await
            .unwrap();
        assert!(cache
            .put("track".into(), 0, sample(3, 0), 0, GIB)
            .await
            .is_err());
        drop(cache);
        let cache = Cache::new(tmp.path());
        assert_eq!(cache.stats(GIB).await.unwrap()["usedBytes"], total);
        assert_eq!(
            cache.status(vec![Some("track".into())]).await.unwrap(),
            json!([0])
        );
        let mut changed = sample(total, 1);
        changed.tag = "v2".into();
        assert!(cache.put("track".into(), 1, changed, 0, GIB).await.unwrap());
        assert_eq!(cache.stats(GIB).await.unwrap()["usedBytes"], 4);
        assert!(cache.get("track".into(), 0).await.is_none());
        cache.shrink(2).await.unwrap();
        assert_eq!(
            cache.stats(2).await.unwrap(),
            json!({"maxBytes":2,"usedBytes":0,"entryCount":0})
        );
    }

    #[tokio::test]
    async fn version_one_migration_preserves_partial_entries_and_overwrites() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Connection::open(tmp.path().join("media.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TABLE blocks(id,part,total,mime,tag,touched,bytes,PRIMARY KEY(id,part));
             CREATE TABLE block_access(id,part,size,total,touched,PRIMARY KEY(id,part));
             CREATE TRIGGER blocks_insert AFTER INSERT ON blocks BEGIN
                INSERT OR REPLACE INTO block_access VALUES(new.id,new.part,length(new.bytes),new.total,new.touched);
             END;
             INSERT INTO blocks VALUES ('complete',0,4,'audio/wav','v1',1,x'74657374');
             PRAGMA user_version=1;",
        )
        .unwrap();
        db.execute(
            "INSERT INTO blocks VALUES ('partial',1,?,'audio/wav','v1',2,x'74657374')",
            [BLOCK + 4],
        )
        .unwrap();
        drop(db);
        let cache = Cache::new(tmp.path());
        assert_eq!(
            cache.stats(8).await.unwrap(),
            json!({"maxBytes":8,"usedBytes":8,"entryCount":2})
        );
        let ids = vec![Some("complete".into()), Some("partial".into())];
        assert_eq!(cache.status(ids.clone()).await.unwrap(), json!([0]));
        assert!(!cache
            .put("partial".into(), 1, sample(BLOCK + 4, 1), 0, 8)
            .await
            .unwrap());
        assert_eq!(cache.stats(8).await.unwrap()["usedBytes"], 8);
        assert_eq!(cache.status(ids).await.unwrap(), json!([0]));
        cache.shrink(0).await.unwrap();
        assert_eq!(cache.stats(8).await.unwrap()["entryCount"], 0);
    }

    #[tokio::test]
    async fn quota_invalidation_and_restart() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Cache::new(tmp.path());
        let block = Block {
            total: 4,
            mime: "audio/wav".into(),
            tag: "v1".into(),
            bytes: Bytes::from_static(b"test"),
        };
        cache
            .put("one".into(), 0, block.clone(), 0, 4)
            .await
            .unwrap();
        cache
            .put("two".into(), 0, block.clone(), 0, 4)
            .await
            .unwrap();
        drop(cache);
        let cache = Cache::new(tmp.path());
        assert_eq!(
            cache
                .status(vec![Some("one".into()), Some("two".into())])
                .await
                .unwrap(),
            json!([1])
        );
        cache.shrink(0).await.unwrap();
        cache.put("late".into(), 0, block, 0, 4).await.unwrap();
        assert_eq!(cache.stats(4).await.unwrap()["usedBytes"], 0);
    }

    #[tokio::test]
    async fn indexed_lru_upgrade_and_corruption_recovery() {
        let home = tempfile::tempdir().unwrap();
        let db = Connection::open(home.path().join("media.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TABLE blocks(id,part,total,mime,tag,touched,bytes,PRIMARY KEY(id,part));
            INSERT INTO blocks VALUES ('old',0,4,'audio/wav','v1',1,x'74657374');",
        )
        .unwrap();
        drop(db);
        let cache = Cache::new(home.path());
        let block = cache.get("old".into(), 0).await.unwrap();
        assert_eq!(
            cache.status(vec![Some("old".into())]).await.unwrap(),
            json!([0])
        );
        cache.put("b".into(), 0, block.clone(), 0, 8).await.unwrap();
        cache.get("old".into(), 0).await.unwrap();
        cache.put("c".into(), 0, block.clone(), 0, 8).await.unwrap();
        assert!(cache.get("b".into(), 0).await.is_none());
        assert_eq!(cache.stats(8).await.unwrap()["usedBytes"], 8);
        let mut changed = block;
        changed.tag = "v2".into();
        changed.total = 3;
        changed.bytes = Bytes::from_static(b"new");
        cache.put("old".into(), 0, changed, 0, 8).await.unwrap();
        assert_eq!(cache.stats(8).await.unwrap()["usedBytes"], 7);
        cache
            .db
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .execute("UPDATE blocks SET bytes=x'00' WHERE id='old'", [])
            .unwrap();
        assert!(cache.get("old".into(), 0).await.is_none());
        assert_eq!(cache.stats(8).await.unwrap()["usedBytes"], 4);
        drop(cache);
        let cache = Cache::new(home.path());
        assert_eq!(cache.stats(8).await.unwrap()["entryCount"], 1);
    }
}
