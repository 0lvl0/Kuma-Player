use super::*;
use files::{Entry, IndexedFile};

#[cfg(test)]
mod benchmark;
mod summary;
#[cfg(test)]
mod tests;
use summary::Checkpoint;
pub(crate) use summary::Summary;

// Signed URLs carry an authenticated suffix while passing through the web
// view. Keep the original 16 KiB limit on durable paths and raw inputs.
pub(super) fn persistent_input(
    core: &Core,
    db: &Connection,
    v: &Value,
) -> Fallible<Option<String>> {
    let raw = required(v, 32_768)?;
    let path = core.media.persistent_path(db, raw);
    if path.as_ref().is_some_and(|p| p.len() > 16_384) {
        return Err("资料库参数无效。".into());
    }
    Ok(path)
}

fn number(v: &Value) -> Fallible<Option<u64>> {
    if v.is_null() {
        return Ok(None);
    }
    let raw = v
        .as_f64()
        .filter(|n| *n >= 0.0 && *n <= (1_u64 << 53) as f64)
        .ok_or("媒体时长或大小无效。")?;
    Ok(Some(raw.round() as u64))
}

pub(crate) fn request(core: &Core, db: &Connection, c: &str, p: &Value) -> Fallible<Value> {
    match c {
        "playback:getState" => {
            let Some(path) = persistent_input(core, db, p)? else {
                return Ok(Value::Null);
            };
            Ok(db.query_row("SELECT position_ms,duration_ms,updated_at FROM playback_positions WHERE file_path=?",
                [&path],|r|Ok(json!({"filePath":path,"positionMs":r.get::<_,u64>(0)?,
                    "durationMs":r.get::<_,Option<u64>>(1)?,"updatedAt":r.get::<_,String>(2)?}))).optional()?.unwrap_or_default())
        }
        "playback:saveState" => save(core, db, p),
        "playback:rememberWork" => remember(core, db, p),
        _ => Err("未知播放记录操作。".into()),
    }
}

/// Queue preparation already resolved a catalog grant under this same lock.
/// Only fetch the two numbers used by the decoder, not the wire response.
pub(crate) fn native_position(
    core: &Core,
    db: &Connection,
    path: &Value,
) -> Option<(u64, Option<u64>)> {
    let path = persistent_input(core, db, path).ok()??;
    db.prepare_cached("SELECT position_ms,duration_ms FROM playback_positions WHERE file_path=?")
        .ok()?
        .query_row([path], |r| Ok((r.get(0)?, r.get(1)?)))
        .ok()
}

fn save(core: &Core, db: &Connection, p: &Value) -> Fallible<Value> {
    let mut checkpoint = Checkpoint::begin(core, db)?;
    let work = p["workId"].as_str().filter(|s| s.starts_with("kikoeru:"));
    let path = if let Some(id) = work {
        let Some(relative) = p["relativePath"].as_str().filter(|s| !s.is_empty()) else {
            return Ok(json!({"ok":false}));
        };
        checkpoint.indexed_path(id, relative, p["mediaId"].as_str(), p["type"].as_str())?
    } else {
        persistent_input(core, db, &p["filePath"])?
    };
    let Some(path) = path else {
        return Ok(json!({"ok":false}));
    };
    let pos = number(&p["positionMs"])?.ok_or("缺少播放位置。")?;
    let duration = number(&p["durationMs"])?;
    let progress = checkpoint.write(&path, work, pos, duration)?;
    Ok(match progress {
        Some(fraction) => json!({"ok":true,"progress":fraction}),
        None => json!({"ok":true}),
    })
}

/// Only used after native_path revalidated the current track and account.
/// A newly advanced work may not yet be indexed by the suspended renderer.
pub(crate) fn save_native(
    core: &Core,
    db: &Connection,
    item: &crate::playback::Track,
    path: String,
    pos: u64,
    duration: Option<u64>,
) -> Fallible<Option<f64>> {
    let mut checkpoint = Checkpoint::begin(core, db)?;
    let id = item.work.work_id.as_str();
    if id.starts_with("kikoeru:") {
        if let Some(path) = checkpoint.indexed_path(
            id,
            &item.relative_path,
            item.media_id.as_deref(),
            Some(item.kind()),
        )? {
            return checkpoint.write(&path, Some(id), pos, duration);
        }
    }
    let path = persistent_input(core, db, &Value::String(path))?.ok_or("无效的播放记录路径。")?;
    checkpoint.write(&path, None, pos, duration)
}

pub(super) fn progress(db: &Connection, id: u64) -> Fallible<()> {
    summary::recompute(db, id, None)
}

fn remember(core: &Core, db: &Connection, p: &Value) -> Fallible<Value> {
    let root_id = index(&p["rootId"])?;
    let root = roots::by_id(db, root_id)?;
    if root["type"] != "kikoeru" || root["status"] == "removed" {
        return Err("Kikoeru 来源不存在或已移除。".into());
    }
    let base = required(&root["path"], 8192)?;
    let mut work = p["work"].clone();
    files::map_urls(&mut work, |url| {
        core.media.persistent_path(db, url).unwrap_or_default()
    });
    let id = required(&work["id"], 1024)?;
    let prefix = format!("kikoeru:root-{root_id}:");
    if !id.starts_with(&prefix)
        || id == prefix
        || work["workKind"] != "folder"
        || work["sourceType"] != "kikoeru"
        || work["metadataJson"]["provider"] != "kikoeru"
        || !work["progress"]
            .as_f64()
            .is_some_and(|p| (0.0..=1.0).contains(&p))
    {
        return Err("Kikoeru 作品与来源不匹配。".into());
    }
    if let Some(roots) = work.get("rootPaths") {
        if !roots.as_array().is_some_and(|s| {
            s.len() == 1
                && s[0]
                    .as_str()
                    .is_some_and(|v| v.trim_end_matches('/') == base)
        }) {
            return Err("Kikoeru 作品根路径与指定来源不匹配。".into());
        }
    }
    let resource = |v: &Value| -> Fallible<String> {
        let url = required(v, 16384)?;
        if !crate::kikoeru::is_allowed_resource(base, url) {
            return Err("媒体地址不属于指定 Kikoeru 来源。".into());
        }
        Ok(url.to_owned())
    };
    let mut files = Vec::new();
    for (field, scope) in [("mediaFiles", "media"), ("subtitleFiles", "subtitle")] {
        let items = work[field]
            .as_array()
            .filter(|v| v.len() <= 50000)
            .ok_or("媒体列表无效。")?;
        for item in items {
            let kind = if scope == "subtitle" {
                "subtitle"
            } else {
                item["type"]
                    .as_str()
                    .filter(|k| matches!(*k, "audio" | "video" | "image"))
                    .ok_or("媒体类型无效。")?
            };
            let remote_id = item.get("id").map(|s| required(s, 1024)).transpose()?;
            if let Some(remote_id) = remote_id {
                let expected = format!("{prefix}{scope}:");
                if !remote_id.starts_with(&expected) || remote_id == expected {
                    return Err("媒体编号与来源不匹配。".into());
                }
            }
            resource(&item["url"])?;
            files.push(IndexedFile {
                kind: kind.to_owned(),
                path: resource(&item["path"])?,
                relative: required(&item["relativePath"], 8192)?.to_owned(),
                remote_id: remote_id.map(str::to_owned),
                stream: if item["streamUrl"].is_null() {
                    None
                } else {
                    Some(resource(&item["streamUrl"])?)
                },
                size: number(&item["sizeBytes"])?.unwrap_or_default(),
                duration: number(&item["durationMs"])?,
                identity: None,
            });
        }
    }
    if !files
        .iter()
        .any(|f| matches!(f.kind.as_str(), "audio" | "video"))
    {
        return Err("Kikoeru 作品尚未加载可播放媒体。".into());
    }
    let cover = if work["coverPath"].is_null() {
        None
    } else {
        Some(resource(&work["coverPath"])?)
    };
    let tx = db.unchecked_transaction()?;
    let row = files::store(
        &tx,
        Entry {
            id,
            root: root_id,
            base,
            title: work["title"].as_str(),
            kind: "folder",
            language: required(&work["language"], 64)?,
            rj: work["rjCode"].as_str(),
            cover: cover.as_deref(),
            remote: Some(&work),
            files: &files,
        },
        p["queueOnly"] != true,
    )?;
    let stamp = tx.query_row("SELECT last_played_at FROM works WHERE id=?", [row], |r| {
        r.get::<_, Option<String>>(0)
    })?;
    tx.commit()?;
    Ok(json!({"ok":true,"lastPlayedAt":stamp}))
}

/// Refresh authorized stream URLs for the same media id before loading progress.
pub(crate) fn refresh_track_links(db: &Connection, stable: &str, tracks: &[Value]) -> Fallible<()> {
    use std::collections::{HashMap, VecDeque};
    let id = db
        .query_row(
            "SELECT id FROM works WHERE stable_id=? AND source_type='kikoeru'",
            [stable],
            |r| r.get::<_, u64>(0),
        )
        .optional()?;
    let Some(id) = id else { return Ok(()) };
    let mut by_id = HashMap::new();
    let mut names = HashMap::new();
    for track in tracks {
        let Some(kind @ ("audio" | "video")) = track["type"].as_str() else {
            continue;
        };
        let media_id = required(&track["id"], 8192)?;
        let name = required(&track["relativePath"], 32768)?;
        let url = required(&track["path"], 32768)?;
        // Some servers reuse one content hash for several directory entries.
        // A duplicate hash alone cannot distinguish their relative names.
        by_id
            .entry((kind, media_id))
            .and_modify(|same| *same = None)
            .or_insert(Some((name, url)));
        names
            .entry(kind)
            .or_insert_with(HashMap::new)
            .entry(name)
            .or_insert_with(VecDeque::new)
            .push_back((media_id, url));
    }
    let mut q = db.prepare_cached(
        "SELECT sort_order,type,path,relative_path,remote_id FROM media_files
        WHERE work_id=? AND remote_id IS NOT NULL AND type IN ('audio','video') ORDER BY sort_order",
    )?;
    let mut rows = q.query([id])?;
    let mut updates = vec![];
    while let Some(row) = rows.next()? {
        let kind = row.get_ref(1)?.as_str()?;
        let path = row.get_ref(2)?.as_str()?;
        let name = row.get_ref(3)?.as_str()?;
        let ordinal = names
            .get_mut(kind)
            .and_then(|media| media.get_mut(name))
            .and_then(VecDeque::pop_front);
        let key = row.get_ref(4)?.as_str()?;
        let next = by_id.get(&(kind, key)).copied().flatten().or_else(|| {
            ordinal
                .filter(|(id, _)| *id == key)
                .map(|(_, url)| (name, url))
        });
        let Some((label, url)) = next else {
            continue;
        };
        if path != url || label != name {
            updates.push((
                row.get::<_, u64>(0)?,
                path.to_owned(),
                url,
                label.to_owned(),
            ));
        }
    }
    if updates.is_empty() {
        return Ok(());
    }
    let mut copy=db.prepare_cached("INSERT INTO playback_positions(file_path,position_ms,duration_ms,updated_at)
        SELECT ?1,position_ms,duration_ms,updated_at FROM playback_positions WHERE file_path=?2
        ON CONFLICT(file_path) DO UPDATE SET position_ms=excluded.position_ms,duration_ms=excluded.duration_ms,
        updated_at=excluded.updated_at WHERE excluded.updated_at>playback_positions.updated_at")?;
    let mut update = db.prepare_cached(
        "UPDATE media_files SET path=?,stream_url=NULL,relative_path=?
        WHERE work_id=? AND sort_order=?",
    )?;
    for (order, old, url, name) in &updates {
        if old != url {
            copy.execute(params![url, old])?;
        }
        update.execute(params![url, name, id, order])?;
    }
    let mut prune = db.prepare_cached(
        "DELETE FROM playback_positions WHERE file_path=?1
        AND NOT EXISTS(SELECT 1 FROM media_files WHERE path=?1)",
    )?;
    for (_, old, url, _) in updates {
        if old != url {
            prune.execute([old])?;
        }
    }
    db.execute("DELETE FROM file_search WHERE work_id=?", [id])?;
    progress(db, id)
}
