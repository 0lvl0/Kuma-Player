use super::{
    comic::{local, Catalog},
    Profile,
};
use crate::Core;
use chrono::{SecondsFormat, Utc};
use rusqlite::{params, types::ValueRef, Connection, OptionalExtension, Row};
use serde_json::{json, Value};
use std::collections::HashSet;

const UNAVAILABLE: &str = "无法读写音声漫画历史。";
const INVALID: &str = "漫画作品或版本不属于当前资料库，请刷新后重试。";
const LOCAL: &str = "local";

#[cfg(test)]
mod local_tests;

fn scoped(work: &Value, p: &Profile) -> bool {
    let prefix = format!("voice-comic:{}:", p.id);
    work["id"]
        .as_str()
        .is_some_and(|s| s.starts_with(&format!("{prefix}work:")))
        && work["mediaFiles"].as_array().is_some_and(|files| {
            let media_prefix = format!("{prefix}media:");
            let mut ids = HashSet::with_capacity(files.len());
            files.iter().all(|f| {
                f["id"] == f["path"]
                    && f["id"]
                        .as_str()
                        .is_some_and(|s| s.starts_with(&media_prefix) && ids.insert(s))
            })
        })
}

// The comic player exposes only video editions. Supplementary audio may
// sort first or have a more recent position, but cannot be resumed here.
fn edition(file: &Value) -> bool {
    file["type"] == "video"
}

pub(super) fn remember(
    core: &Core,
    p: &Profile,
    input: &Value,
    catalog: &Catalog,
) -> Result<Value, String> {
    let work_id = input["workId"].as_str().ok_or(INVALID)?;
    let media_id = input["mediaId"].as_str().ok_or(INVALID)?;
    let db = core.db.lock().map_err(|_| UNAVAILABLE)?;
    let snapshot =
        match catalog.get(work_id) {
            Some(work) => work.clone(),
            None => {
                let text = db.query_row(
                "SELECT snapshot_json FROM voice_comic_history WHERE source_id=? AND work_id=?",
                params![p.id, work_id], |row| row.get::<_, String>(0),
            ).map_err(|_| INVALID)?;
                serde_json::from_str(&text).map_err(|_| INVALID)?
            }
        };
    if snapshot["id"] != work_id
        || !scoped(&snapshot, p)
        || !snapshot["mediaFiles"]
            .as_array()
            .is_some_and(|files| files.iter().any(|f| edition(f) && f["id"] == media_id))
    {
        return Err(INVALID.into());
    }
    record(&db, &p.id, work_id, media_id, &snapshot.to_string())
}

pub(super) fn local_remember(core: &Core, input: &Value) -> Result<Value, String> {
    let work_id = input["workId"].as_str().ok_or(INVALID)?;
    let media_id = input["mediaId"].as_str().ok_or(INVALID)?;
    let db = core.db.lock().map_err(|_| UNAVAILABLE)?;
    // Only the current index can authorize a local edition. A saved history
    // row must not revive a removed folder or accept another work's video.
    let valid = db
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM local_comic_files
          WHERE work_id=? AND media_id=? AND kind='video')",
        )
        .and_then(|mut query| query.query_row([work_id, media_id], |row| row.get::<_, bool>(0)))
        .map_err(|_| UNAVAILABLE)?;
    if !valid {
        return Err(INVALID.into());
    }
    // Local links are short lived. Never persist a gateway URL or a local
    // path here, even if the file is still in the index.
    record(&db, LOCAL, work_id, media_id, "{}")
}

fn record(
    db: &Connection,
    source: &str,
    work_id: &str,
    media_id: &str,
    snapshot: &str,
) -> Result<Value, String> {
    let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    db.execute(
        "INSERT INTO voice_comic_history(source_id,work_id,snapshot_json,last_media_id,last_played_at)
         VALUES(?,?,?,?,?) ON CONFLICT(source_id,work_id) DO UPDATE SET
         snapshot_json=excluded.snapshot_json,last_media_id=excluded.last_media_id,last_played_at=excluded.last_played_at",
        params![source, work_id, snapshot, media_id, now],
    ).map_err(|_| UNAVAILABLE)?;
    Ok(json!({"lastPlayedAt":now}))
}

struct Position {
    position: u64,
    duration: Option<u64>,
    updated: String,
}

// Decode both the batch join and the single-edition lookup the same way.
// Missing or damaged positions should not hide the work. A bad duration can
// still fall back to the duration supplied by the catalog.
fn read_position(row: &Row<'_>, start: usize) -> rusqlite::Result<Option<Position>> {
    let millis = |value: ValueRef<'_>| value.as_i64().ok().and_then(|n| u64::try_from(n).ok());
    let (Some(position), Ok(updated)) = (
        millis(row.get_ref(start)?),
        row.get_ref(start + 2)?.as_str(),
    ) else {
        return Ok(None);
    };
    Ok(Some(Position {
        position,
        duration: millis(row.get_ref(start + 1)?),
        updated: updated.to_owned(),
    }))
}

fn position(db: &Connection, file: &Value) -> rusqlite::Result<Option<Position>> {
    db.prepare_cached(
        "SELECT position_ms, duration_ms, updated_at FROM playback_positions WHERE file_path=?",
    )?
    .query_row([file["path"].as_str().unwrap_or_default()], |row| {
        read_position(row, 0)
    })
    .optional()
    .map(Option::flatten)
}

fn apply(
    work: &mut Value,
    last_id: &str,
    mut played: String,
    lookup: impl Fn(&Value) -> rusqlite::Result<Option<Position>>,
) -> Result<(), String> {
    let files = work["mediaFiles"].as_array().ok_or(INVALID)?;
    let mut selected = files.iter().find(|f| edition(f) && f["id"] == last_id);
    // A late pause from another edition may have a newer timestamp. Only
    // choose by timestamp if the explicitly selected edition disappeared.
    let mut state = None;
    if let Some(file) = selected {
        state = lookup(file).map_err(|_| UNAVAILABLE)?;
    } else {
        for file in files.iter().filter(|f| edition(f)) {
            selected.get_or_insert(file);
            if let Some(next) = lookup(file).map_err(|_| UNAVAILABLE)? {
                if state.as_ref().is_none_or(|s| next.updated > s.updated) {
                    selected = Some(file);
                    state = Some(next);
                }
            }
        }
    }
    let id = selected.map(|f| f["id"].clone()).unwrap_or_default();
    let elapsed = state.as_ref().map_or(0, |s| s.position);
    let duration = state
        .as_ref()
        .and_then(|s| s.duration)
        .filter(|n| *n > 0)
        .map(|n| n as f64)
        .or_else(|| selected.and_then(|f| f["durationMs"].as_f64()))
        .unwrap_or(0.);
    if let Some(position) = state {
        played = played.max(position.updated);
    }
    work["progress"] = json!(if duration > 0. {
        (elapsed as f64 / duration).min(1.)
    } else {
        0.
    });
    work["lastPlayedAt"] = json!(played);
    work["metadataJson"]["voiceComicLastPlayedMediaId"] = id;
    work["metadataJson"]["voiceComicLastPositionMs"] = json!(elapsed);
    Ok(())
}

// An old or damaged record can contain non-text or invalid UTF-8 in a
// TEXT column. Skip just that record, but propagate query and I/O failures.
fn text<'a>(row: &'a Row<'_>, index: usize) -> Result<Option<&'a str>, String> {
    Ok(row.get_ref(index).map_err(|_| UNAVAILABLE)?.as_str().ok())
}

pub(super) fn recent(core: &Core, p: &Profile, catalog: &Catalog) -> Result<Vec<Value>, String> {
    let db = core.db.lock().map_err(|_| UNAVAILABLE)?;
    let mut query = db.prepare(
        "SELECT work_id,snapshot_json,last_media_id,last_played_at FROM voice_comic_history WHERE source_id=?"
    ).map_err(|_| UNAVAILABLE)?;
    let mut rows = query.query([&p.id]).map_err(|_| UNAVAILABLE)?;
    let mut result = Vec::new();
    while let Some(row) = rows.next().map_err(|_| UNAVAILABLE)? {
        let (Some(work_id), Some(last_id), Some(played)) =
            (text(row, 0)?, text(row, 2)?, text(row, 3)?)
        else {
            continue;
        };
        // A recent entry can outlive an unsuccessful snapshot write. Prefer
        // the accepted live resources, but keep offline-only history usable.
        let mut work = if let Some(live) = catalog.get(work_id) {
            live.clone()
        } else {
            let Some(snapshot) = text(row, 1)? else {
                continue;
            };
            let Ok(work) = serde_json::from_str::<Value>(snapshot) else {
                continue;
            };
            work
        };
        if work["id"] != work_id || !scoped(&work, p) || !work["metadataJson"].is_object() {
            continue;
        }
        apply(&mut work, last_id, played.to_owned(), |file| {
            position(&db, file)
        })?;
        result.push(work);
    }
    result.sort_by(|a, b| b["lastPlayedAt"].as_str().cmp(&a["lastPlayedAt"].as_str()));
    Ok(result)
}

pub(super) fn local_recent(core: &Core) -> Result<Vec<Value>, String> {
    let db = core.db.lock().map_err(|_| UNAVAILABLE)?;
    // Keep bookmarks when a folder is removed, but only resolve IDs that
    // still have at least one playable edition in a registered directory.
    let mut query = db
        .prepare_cached(
            "SELECT h.work_id FROM voice_comic_history h
              WHERE h.source_id=? AND EXISTS(SELECT 1 FROM local_comic_files f
                WHERE f.work_id=h.work_id AND f.kind='video')",
        )
        .map_err(|_| UNAVAILABLE)?;
    let mut rows = query.query([LOCAL]).map_err(|_| UNAVAILABLE)?;
    let mut ids = Vec::new();
    while let Some(row) = rows.next().map_err(|_| UNAVAILABLE)? {
        if let Some(id) = text(row, 0)? {
            ids.push(id.to_owned());
        }
    }
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut works = local::works(core, &db, Some(&ids))?;
    local_merge(&db, &mut works)?;
    works.retain(|work| {
        work["lastPlayedAt"].is_string()
            && work["metadataJson"]["voiceComicLastPlayedMediaId"].is_string()
    });
    works.sort_by(|a, b| b["lastPlayedAt"].as_str().cmp(&a["lastPlayedAt"].as_str()));
    Ok(works)
}

// Keep offline history in sync only after a valid page/index has been accepted.
// Store raw relative resources, never WebView routes, and preserve play times,
// edition choices and history for works not included in the refreshed page.
pub(super) fn refresh_snapshots<'a>(
    core: &Core,
    p: &Profile,
    works: impl Iterator<Item = &'a Value>,
) -> Result<(), String> {
    let works: Vec<_> = works.collect();
    if works.is_empty() {
        return Ok(());
    }
    let ids: Vec<_> = works.iter().map(|w| &w["id"]).collect();
    let batch = serde_json::to_string(&ids).map_err(|_| INVALID)?;
    let mut db = core.db.lock().map_err(|_| UNAVAILABLE)?;
    let mut run = || -> rusqlite::Result<()> {
        let indices = db
            .prepare_cached(
                "SELECT batch.key FROM json_each(?2) AS batch CROSS JOIN voice_comic_history h
             WHERE h.source_id=?1 AND h.work_id=batch.value",
            )?
            .query_map(params![p.id, batch], |row| row.get::<_, usize>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if indices.is_empty() {
            return Ok(());
        }
        let tx = db.transaction()?;
        {
            let mut update = tx.prepare_cached(
                "UPDATE voice_comic_history SET snapshot_json=?3
                 WHERE source_id=?1 AND work_id=?2 AND snapshot_json<>?3",
            )?;
            for index in indices {
                let work = works[index];
                update.execute(params![p.id, work["id"].as_str(), work.to_string()])?;
            }
        }
        tx.commit()
    };
    run().map_err(|_| UNAVAILABLE.into())
}

pub(super) fn merge(core: &Core, p: &Profile, works: &mut [Value]) -> Result<(), String> {
    let db = core.db.lock().map_err(|_| UNAVAILABLE)?;
    merge_source(&db, &p.id, works)
}

pub(super) fn local_merge(db: &Connection, works: &mut [Value]) -> Result<(), String> {
    merge_source(db, LOCAL, works)
}

fn merge_source(db: &Connection, source: &str, works: &mut [Value]) -> Result<(), String> {
    if works.is_empty() {
        return Ok(());
    }
    let ids = works
        .iter()
        .map(|w| w["id"].as_str().ok_or(INVALID))
        .collect::<Result<Vec<_>, _>>()?;
    let batch = serde_json::to_string(&ids).map_err(|_| INVALID)?;
    // Walk the requested IDs in json_each, probing the composite primary key.
    // Its array index maps each hit directly back to the caller's ordering.
    let mut query = db
        .prepare_cached(
            "SELECT batch.key,h.last_media_id,h.last_played_at,
                pos.position_ms,pos.duration_ms,pos.updated_at
           FROM json_each(?2) AS batch
           CROSS JOIN voice_comic_history AS h
           LEFT JOIN playback_positions AS pos ON pos.file_path=h.last_media_id
          WHERE h.source_id=?1 AND h.work_id=batch.value",
        )
        .map_err(|_| UNAVAILABLE)?;
    let mut rows = query
        .query(params![source, batch])
        .map_err(|_| UNAVAILABLE)?;
    while let Some(row) = rows.next().map_err(|_| UNAVAILABLE)? {
        let index = row.get::<_, usize>(0).map_err(|_| UNAVAILABLE)?;
        let work = works.get_mut(index).ok_or(INVALID)?;
        let (Some(last_id), Some(played)) = (text(row, 1)?, text(row, 2)?) else {
            continue;
        };
        apply(work, last_id, played.to_owned(), |file| {
            // Only a removed edition needs to probe its alternative files.
            if file["id"] != last_id {
                return position(db, file);
            }
            read_position(row, 3)
        })?;
    }
    Ok(())
}
