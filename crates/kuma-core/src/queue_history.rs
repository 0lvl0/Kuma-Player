//! Per-work queue state. The hot row never contains an ordering blob.
//! File keys identify occurrences inside a work, never granted URLs.
use crate::{kikoeru, playback_plan::Repeat, Core};
use rusqlite::{
    params, types::ValueRef, Connection, OptionalExtension, Transaction, TransactionBehavior,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Arc,
};

const INVALID: &str = "队列记录无效。";
const FAILED: &str = "无法访问播放队列记录。";
const LIMIT: usize = 50_000;
const MAX_BYTES: usize = 16 * 1024 * 1024;

pub(crate) fn init(db: &Connection) -> Result<(), String> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS queue_heads (
          scope TEXT NOT NULL, work TEXT NOT NULL, track TEXT NOT NULL, repeat_mode TEXT NOT NULL,
          PRIMARY KEY(scope,work)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS queue_orders (
          scope TEXT NOT NULL, work TEXT NOT NULL, manual TEXT, shuffled TEXT,
          PRIMARY KEY(scope,work),
          FOREIGN KEY(scope,work) REFERENCES queue_heads(scope,work) ON DELETE CASCADE
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS queue_renames (
          work TEXT PRIMARY KEY, scope TEXT NOT NULL DEFAULT '' CHECK(scope=''),
          root INTEGER NOT NULL, expected BLOB NOT NULL, mapping TEXT NOT NULL,
          FOREIGN KEY(scope,work) REFERENCES queue_heads(scope,work) ON DELETE CASCADE
        ) WITHOUT ROWID;
        -- An explicit selection wins, even a no-op upsert of the same name.
        CREATE TRIGGER IF NOT EXISTS cancel_queue_rename BEFORE INSERT ON queue_heads
          WHEN NEW.scope='' AND EXISTS(SELECT 1 FROM queue_renames WHERE work=NEW.work)
          BEGIN DELETE FROM queue_renames WHERE work=NEW.work; END;",
    )
    .map_err(|_| FAILED.to_owned())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Order {
    pub manual: Option<Vec<String>>,
    pub shuffled: Option<Vec<String>>,
}

fn valid_key(s: &str) -> bool {
    let mut parts = s.splitn(3, ':');
    let n = parts.next().and_then(|n| n.parse::<u32>().ok());
    let kind = parts.next();
    let path = parts.next().unwrap_or_default();
    n.is_some_and(|i| i < LIMIT as u32)
        && matches!(kind, Some("audio" | "video"))
        && !path.is_empty()
        && path.len() <= 32768
        && !path.contains('\0')
        && !path.starts_with(['/', '\\'])
        && !path.contains("://")
        && !matches!(path.as_bytes(), [_, b':', b'/' | b'\\', ..])
}

fn valid_work(s: &str) -> bool {
    !s.is_empty() && s.len() <= 8192 && !s.contains('\0') && !s.contains("://")
}

pub(crate) struct Layout {
    pub manual: Option<String>,
    pub shuffled: Option<String>,
}

impl Layout {
    fn from_wire(order: Order) -> Result<Self, String> {
        Ok(Self {
            manual: order.manual.map(encode).transpose()?,
            shuffled: order.shuffled.map(encode).transpose()?,
        })
    }
}

// Stream bounded rows into a single SQLite value. In particular the native
// queue never needs a second Vec<String> of the complete directory.
pub(crate) fn encode(items: impl IntoIterator<Item = String>) -> Result<String, String> {
    let mut bytes = vec![b'['];
    for (i, item) in items.into_iter().enumerate() {
        if i >= LIMIT || !valid_key(&item) {
            return Err(INVALID.into());
        }
        if i > 0 {
            bytes.push(b',');
        }
        serde_json::to_writer(&mut bytes, &item).map_err(|_| INVALID)?;
        if bytes.len() >= MAX_BYTES {
            return Err(INVALID.into());
        }
    }
    if bytes.len() == 1 {
        return Err(INVALID.into());
    }
    bytes.push(b']');
    String::from_utf8(bytes).map_err(|_| INVALID.into())
}

// Only current local directory rows can prove that two relative names
// identify one file. Never apply these translations to a later selection.
#[derive(Default)]
pub(crate) struct LocalRenames(HashMap<String, String>);

impl LocalRenames {
    pub(crate) fn record(&mut self, kind: &str, old: &str, new: &str) {
        let key = format!("0:{kind}:{new}");
        if valid_key(&key) {
            self.0.insert(format!("0:{kind}:{old}"), key);
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    // Leave an unreadable field untouched. A removed or unknown entry is
    // not evidence of a rename, and may become available again.
    fn order<'a>(
        &'a self,
        text: &str,
        used: &mut BTreeMap<&'a String, &'a String>,
    ) -> Option<String> {
        if text.len() > MAX_BYTES {
            return None;
        }
        let keys: Vec<String> = serde_json::from_str(text).ok()?;
        if keys.len() > LIMIT || !keys.iter().any(|k| self.0.contains_key(k)) {
            return None;
        }
        // A previously unavailable destination may already have its own
        // slot. Keep that slot. A swap moves both keys in one pass.
        let fixed: HashSet<_> = keys.iter().filter(|k| !self.0.contains_key(*k)).collect();
        let result = encode(keys.iter().filter_map(|key| match self.0.get(key) {
            Some(next) if fixed.contains(next) => None,
            Some(next) => Some(next.clone()),
            None => Some(key.clone()),
        }))
        .ok()?;
        used.extend(keys.iter().filter_map(|key| self.0.get_key_value(key)));
        Some(result)
    }

    // The catalog and queue use separate WAL files. Commit a short intent
    // before publishing the catalog. Removing it and changing the queue then
    // always commit together. A new selection can cancel it in between.
    pub(crate) fn stage<'a>(
        &self,
        catalog: &Connection,
        store: &'a Connection,
        work: &str,
        retry: Option<&[u8]>,
    ) -> rusqlite::Result<Transaction<'a>> {
        let mut db = store.unchecked_transaction()?;
        let claim = |db: &Connection, stamp: &[u8]| {
            db.execute(
                "DELETE FROM queue_renames WHERE work=? AND expected=?",
                params![work, stamp],
            )
        };
        if let Some(expected) = retry {
            if claim(&db, expected)? == 0 {
                return Ok(db);
            }
        }

        let mut hash = Sha256::new();
        let mut used = BTreeMap::new();
        let saved = db
            .query_row(
                "SELECT h.track,o.manual,o.shuffled,h.repeat_mode
             FROM queue_heads h LEFT JOIN queue_orders o USING(scope,work)
             WHERE h.scope='' AND h.work=?",
                [work],
                |r| {
                    let head = r
                        .get_ref(0)?
                        .as_str()
                        .ok()
                        .and_then(|k| self.0.get_key_value(k));
                    used.extend(head);
                    let mut order = |value: ValueRef<'_>| {
                        value
                            .as_str()
                            .ok()
                            .and_then(|text| self.order(text, &mut used))
                    };
                    let manual = order(r.get_ref(1)?);
                    let shuffled = order(r.get_ref(2)?);
                    if head.is_none() && manual.is_none() && shuffled.is_none() {
                        return Ok(None);
                    }
                    hash.update([
                        head.is_some() as u8,
                        manual.is_some() as u8,
                        shuffled.is_some() as u8,
                    ]);
                    // Hash the exact old fields without copying either large order.
                    for i in 0..4 {
                        let value = r.get_ref(i)?;
                        hash.update([value.data_type() as u8]);
                        if let Some(bytes) = value.as_bytes_or_null()? {
                            hash.update((bytes.len() as u64).to_le_bytes());
                            hash.update(bytes);
                        }
                    }
                    Ok(Some((head, manual, shuffled)))
                },
            )
            .optional()?;
        let Some((head, manual, shuffled)) = saved.flatten() else {
            return Ok(db);
        };

        // Only the exact post-scan catalog is evidence of a successful first
        // commit. A rolled-back swap can have the very same paths and sizes.
        let mapping = serde_json::to_string(&used)
            .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
        hash.update((mapping.len() as u64).to_le_bytes());
        hash.update(&mapping);
        let root = catalog
            .query_row(
                "SELECT w.id,w.root_id,i.tracks FROM works w JOIN local_work_identity i
             ON i.work_id=w.id WHERE w.stable_id=?",
                [work],
                |r| {
                    hash.update(r.get::<_, u64>(0)?.to_le_bytes());
                    let root = r.get::<_, u64>(1)?;
                    hash.update(root.to_le_bytes());
                    hash.update(r.get_ref(2)?.as_str()?);
                    Ok(root)
                },
            )
            .optional()?;
        let Some(root) = root else {
            return Ok(db);
        };
        let stamp: [u8; 32] = hash.finalize().into();
        if let Some(expected) = retry {
            if expected != stamp {
                return Ok(db);
            }
        } else {
            db.execute(
                "INSERT INTO queue_renames(work,root,expected,mapping) VALUES(?,?,?,?)",
                params![work, root, stamp, mapping],
            )?;
            db.commit()?;
            db = store.unchecked_transaction()?;
            if claim(&db, &stamp)? == 0 {
                return Ok(db);
            }
        }
        if let Some((old, new)) = head {
            db.execute(
                "UPDATE queue_heads SET track=? WHERE scope='' AND work=? AND track=?",
                params![new, work, old],
            )?;
        }
        if manual.is_some() || shuffled.is_some() {
            db.execute(
                "UPDATE queue_orders SET manual=coalesce(?,manual),shuffled=coalesce(?,shuffled)
                 WHERE scope='' AND work=?",
                params![manual, shuffled, work],
            )?;
        }
        Ok(db)
    }
}

pub(crate) fn recover(
    catalog: &Connection,
    store: &Connection,
    root: Option<u64>,
) -> rusqlite::Result<()> {
    let mut stmt = store.prepare("SELECT work FROM queue_renames WHERE ?1 IS NULL OR root=?1")?;
    let pending = stmt
        .query_map([root], |r| r.get::<_, String>(0))?
        .collect::<Vec<_>>();
    if pending.is_empty() {
        return Ok(());
    }
    // Another process may still be between intent and catalog commit.
    let fence = Transaction::new_unchecked(catalog, TransactionBehavior::Immediate)?;
    let mut status = Ok(());
    for work in pending {
        if let Err(error) = work.and_then(|work| recover_one(&fence, store, &work)) {
            status = Err(error);
        }
    }
    status
}

fn recover_one(catalog: &Connection, store: &Connection, work: &str) -> rusqlite::Result<()> {
    let row = store
        .query_row(
            "SELECT expected,mapping FROM queue_renames WHERE work=?",
            [work],
            |r| {
                let expected = r.get::<_, [u8; 32]>(0).ok();
                let mapping = r
                    .get_ref(1)?
                    .as_str()
                    .ok()
                    .and_then(|s| serde_json::from_str(s).ok());
                Ok(expected.zip(mapping))
            },
        )
        .optional()?;
    match row {
        None => Ok(()), // A more recent selection already cancelled this move.
        Some(Some((expected, mapping))) => LocalRenames(mapping)
            .stage(catalog, store, work, Some(&expected))?
            .commit(),
        Some(None) => {
            // Drop only the malformed intent. Never alter the user's queue.
            store.execute("DELETE FROM queue_renames WHERE work=?", [work])?;
            eprintln!("无法读取待恢复的改名记录，已保留原播放队列。");
            Ok(())
        }
    }
}

fn repeat_name(mode: Repeat) -> &'static str {
    match mode {
        Repeat::All => "all",
        Repeat::One => "one",
        Repeat::Off => "off",
    }
}

pub(crate) struct Head<'a> {
    pub scope: &'a str,
    pub work: &'a str,
    pub track: &'a str,
    pub repeat: Repeat,
}

// A file-tree queue owns neither repeat nor order. Keep both in place even
// when the folder was opened without first reading the album's saved state.
pub(crate) fn write_track(core: &Core, scope: &str, work: &str, track: &str) -> Result<(), String> {
    if !valid_work(work) || !valid_key(track) {
        return Err(INVALID.into());
    }
    let db = core.store.lock().map_err(|_| FAILED)?;
    db.prepare_cached(
        "INSERT INTO queue_heads(scope,work,track,repeat_mode) VALUES(?,?,?,'off')
         ON CONFLICT(scope,work) DO UPDATE SET track=excluded.track WHERE track<>excluded.track",
    )
    .and_then(|mut stmt| stmt.execute(params![scope, work, track]))
    .map_err(|_| FAILED)?;
    Ok(())
}

fn put_head(db: &Connection, h: &Head<'_>, import: bool) -> rusqlite::Result<bool> {
    let sql = if import {
        // A skipped legacy import is not a selection. Do not fire BEFORE INSERT.
        "INSERT OR IGNORE INTO queue_heads(scope,work,track,repeat_mode)
         SELECT ?1,?2,?3,?4 WHERE NOT EXISTS(
           SELECT 1 FROM queue_heads WHERE scope=?1 AND work=?2)"
    } else {
        "INSERT INTO queue_heads(scope,work,track,repeat_mode) VALUES(?,?,?,?)
          ON CONFLICT(scope,work) DO UPDATE SET track=excluded.track,repeat_mode=excluded.repeat_mode
          WHERE track<>excluded.track OR repeat_mode<>excluded.repeat_mode"
    };
    db.prepare_cached(sql)?
        .execute(params![h.scope, h.work, h.track, repeat_name(h.repeat)])
        .map(|n| n > 0)
}

/// Called on a blocking worker. Head-only selection is a single prepared
/// statement. Layout changes commit the cursor and order in one transaction.
pub(crate) fn write(
    core: &Core,
    h: Head<'_>,
    order: Option<Layout>,
    import: bool,
) -> Result<bool, String> {
    if !valid_work(h.work) || !valid_key(h.track) {
        return Err(INVALID.into());
    }
    let db = core.store.lock().map_err(|_| FAILED)?;
    let Some(Layout { manual, shuffled }) = order else {
        put_head(&db, &h, false).map_err(|_| FAILED)?;
        return Ok(true);
    };
    let tx = db.unchecked_transaction().map_err(|_| FAILED)?;
    let changed = put_head(&tx, &h, import).map_err(|_| FAILED)?;
    if import && !changed {
        return Ok(false);
    }
    if manual.is_none() && shuffled.is_none() {
        tx.execute(
            "DELETE FROM queue_orders WHERE scope=? AND work=?",
            params![h.scope, h.work],
        )
        .map_err(|_| FAILED)?;
    } else {
        tx.execute(
            "INSERT INTO queue_orders(scope,work,manual,shuffled) VALUES(?,?,?,?)
          ON CONFLICT(scope,work) DO UPDATE SET manual=excluded.manual, shuffled=excluded.shuffled
          WHERE manual IS NOT excluded.manual OR shuffled IS NOT excluded.shuffled",
            params![h.scope, h.work, manual, shuffled],
        )
        .map_err(|_| FAILED)?;
    }
    tx.commit().map_err(|_| FAILED)?;
    Ok(true)
}

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    Read {
        #[serde(default)]
        head_only: bool,
    },
    Save {
        scope: String,
        track: String,
        repeat_mode: Repeat,
        order: Option<Order>,
        #[serde(default)]
        track_only: bool,
        #[serde(default)]
        import: bool,
    },
    Forget {
        scope: String,
    },
}

fn read(core: &Core, scope: &str, work: &str, head_only: bool) -> Result<Value, String> {
    let (mut value, order) = {
        let db = core.store.lock().map_err(|_| FAILED)?;
        let head = db
            .prepare_cached("SELECT track,repeat_mode FROM queue_heads WHERE scope=? AND work=?")
            .map_err(|_| FAILED)?
            .query_row(params![scope, work], |r| {
                Ok(json!({"track":r.get::<_,String>(0)?,"repeatMode":r.get::<_,String>(1)?}))
            })
            .optional()
            .map_err(|_| FAILED)?;
        let Some(head) = head else {
            return Ok(Value::Null);
        };
        let order = if head_only {
            None
        } else {
            db.query_row(
                "SELECT manual,shuffled FROM queue_orders WHERE scope=? AND work=?",
                params![scope, work],
                |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?,
                        r.get::<_, Option<String>>(1)?,
                    ))
                },
            )
            .optional()
            .map_err(|_| FAILED)?
        };
        (head, order)
    };
    if let Some((manual, shuffled)) = order {
        for (name, field) in [("manual", manual), ("shuffled", shuffled)] {
            if let Some(text) = field {
                if text.len() > MAX_BYTES {
                    return Err(INVALID.into());
                }
                value[name] = serde_json::from_str(&text).map_err(|_| INVALID)?;
            }
        }
    }
    Ok(value)
}

pub(crate) async fn dispatch(core: &Arc<Core>, mut input: Value) -> Result<Value, String> {
    let work = input
        .as_object_mut()
        .and_then(|args| args.remove("workId"))
        .and_then(|id| match id {
            Value::String(s) if valid_work(&s) => Some(s),
            _ => None,
        })
        .ok_or(INVALID)?;
    let owner = core.clone();
    tokio::task::spawn_blocking(move || {
        let action = serde_json::from_value::<Action>(input).map_err(|_| INVALID)?;
        // Resolve the active account without carrying tokens or credentials
        // into preferences. A delayed mutation cannot cross an account switch.
        let scope = kikoeru::queue_scope(&owner, &work)?;
        match action {
            Action::Read { head_only } => {
                let saved = read(&owner, &scope, &work, head_only)?;
                let mut reply = json!({"scope":scope});
                reply["saved"] = saved;
                Ok(reply)
            }
            Action::Save {
                scope: expected,
                track,
                repeat_mode,
                track_only,
                order,
                import,
            } if expected == scope && (!import || order.is_some()) => {
                if track_only {
                    if order.is_some() {
                        return Err(INVALID.into());
                    }
                    write_track(&owner, &scope, &work, &track)?;
                    return Ok(Value::Bool(true));
                }
                if import && !scope.is_empty() {
                    // Legacy renderer keys did not include the account. Only
                    // claim a remote record when its saved grants identify
                    // one source account. Leave ambiguous history untouched.
                    let db = owner.db.lock().map_err(|_| FAILED)?;
                    let mut stmt = db
                        .prepare_cached(
                            "SELECT DISTINCT scope FROM kikoeru_resources WHERE work_id=? LIMIT 2",
                        )
                        .map_err(|_| FAILED)?;
                    let scopes = stmt
                        .query_map([&work], |r| r.get::<_, String>(0))
                        .map_err(|_| FAILED)?
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(|_| FAILED)?;
                    if scopes.len() != 1 || scopes[0] != scope {
                        return Ok(Value::Bool(false));
                    }
                }
                let success = write(
                    &owner,
                    Head {
                        scope: &scope,
                        work: &work,
                        track: &track,
                        repeat: repeat_mode,
                    },
                    order.map(Layout::from_wire).transpose()?,
                    import,
                )?;
                Ok(Value::Bool(success))
            }
            Action::Forget { scope: expected } if expected == scope => {
                owner
                    .store
                    .lock()
                    .map_err(|_| FAILED)?
                    .execute(
                        "DELETE FROM queue_heads WHERE scope=? AND work=?",
                        params![scope, work],
                    )
                    .map_err(|_| FAILED)?;
                Ok(Value::Null)
            }
            _ => Err(INVALID.into()),
        }
    })
    .await
    .map_err(|_| FAILED)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ten_thousand_tracks_only_update_the_cursor_after_ordering() {
        let tmp = tempfile::tempdir().unwrap();
        let core = Core::open(tmp.path().into()).unwrap();
        let key = |i| format!("0:audio:海边/第{i:05}轨.wav");
        let work = "local:root-1:album";
        let head = |track| Head {
            scope: "",
            work,
            track,
            repeat: Repeat::All,
        };
        let initial = key(0);
        let order = Layout {
            manual: Some(encode((0..10000).rev().map(key)).unwrap()),
            shuffled: Some(encode((0..10000).map(|i| key((i * 71) % 10000))).unwrap()),
        };
        let bytes = order.manual.as_ref().unwrap().len() + order.shuffled.as_ref().unwrap().len();
        write(&core, head(&initial), Some(order), false).unwrap();
        // Measure only the 100 cursor changes in this isolated temporary DB.
        // Row counts alone would miss rewriting a large blob on the same row.
        let page_size: u64 = {
            let db = core.store.lock().unwrap();
            let busy: i64 = db
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
                .unwrap();
            assert_eq!(busy, 0);
            db.query_row("PRAGMA page_size", [], |row| row.get(0))
                .unwrap()
        };
        let changes = || core.store.lock().unwrap().total_changes();
        let before = changes();
        let mut max = 0;
        for i in 1..=100 {
            let track = key((i * 71) % 10000);
            max = max.max(work.len() + track.len() + repeat_name(Repeat::All).len());
            write(
                &core,
                Head {
                    scope: "",
                    work,
                    track: &track,
                    repeat: Repeat::All,
                },
                None,
                false,
            )
            .unwrap();
        }
        let writes = changes() - before;
        assert_eq!(writes, 100);
        let wal_bytes = || {
            std::fs::metadata(tmp.path().join("preferences.sqlite-wal"))
                .unwrap()
                .len()
        };
        let written = wal_bytes();
        // SQLite has one 32-byte WAL header and one 24-byte header per page.
        let frames = (written - 32) / (page_size + 24);
        assert!((100..=200).contains(&frames), "{frames} WAL frames");
        let current = key(7100);
        write(&core, head(&current), None, false).unwrap();
        assert_eq!(changes() - before, writes);
        assert_eq!(wal_bytes(), written);
        assert!(max < 1024);
        assert!(bytes > 500000);
        let cursor = read(&core, "", work, true).unwrap();
        assert_eq!(cursor, json!({"track":key(7100),"repeatMode":"all"}));
        let all = read(&core, "", work, false).unwrap();
        assert_eq!(all["manual"][9999], key(0));
        assert_eq!(all["shuffled"][100], cursor["track"]);
        eprintln!("10k dual orders: {bytes} B, 100 selections: {writes} changed rows, cursor fields at most {max} B");
        eprintln!("SQLite WAL: {frames} frames of {page_size} B, {written} B total, unchanged selection adds 0 B");
    }
}
