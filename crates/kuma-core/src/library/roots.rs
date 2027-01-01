use super::*;
use crate::kikoeru;

#[cfg(test)]
mod tests;

pub(super) fn list(db: &Connection, kind: Option<&str>) -> Fallible<Vec<Value>> {
    let mut query = db.prepare(
        "SELECT r.*,(SELECT count(*) FROM works w WHERE w.root_id=r.id) AS work_count
        FROM library_roots r WHERE (?1 IS NULL OR r.type=?1)
        AND NOT (r.type='kikoeru' AND r.status='removed' AND r.preserve_history=0)
        AND r.id NOT IN (SELECT root_id FROM offline_roots) ORDER BY r.updated_at DESC,r.id DESC",
    )?;
    let rows=query.query_map([kind], |r|Ok(json!({
        "id":r.get::<_,u64>("id")?, "type":r.get::<_,String>("type")?,
        "path":r.get::<_,String>("path")?, "name":r.get::<_,String>("name")?,
        "workDirectoryDepth":r.get::<_,u8>("depth")?, "status":r.get::<_,String>("status")?,
        "lastScannedAt":r.get::<_,Option<String>>("last_scanned_at")?,
        "lastSeenAt":r.get::<_,Option<String>>("last_seen_at")?,
        "lastError":r.get::<_,Option<String>>("last_error")?, "workCount":r.get::<_,u64>("work_count")?
    })))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub(super) fn by_id(db: &Connection, id: u64) -> Fallible<Value> {
    list(db, None)?
        .into_iter()
        .find(|r| r["id"] == id)
        .ok_or_else(|| "资料库来源不存在。".into())
}

pub fn remote_roots(db: &Connection) -> Result<Vec<Value>, String> {
    list(db, Some("kikoeru")).map_err(|e| e.to_string())
}

fn write_remote(
    db: &Connection,
    f: impl FnOnce(&Connection) -> Fallible<Value>,
) -> Fallible<Value> {
    // Credentials may be written by the caller in the same transaction.
    if !db.is_autocommit() {
        return f(db);
    }
    let tx = db.unchecked_transaction()?;
    let root = f(&tx)?;
    tx.commit()?;
    Ok(root)
}

pub fn upsert_remote(db: &Connection, url: &str, name: &str, asmr: bool) -> Result<Value, String> {
    write_remote(db, |db| {
        let url = kikoeru::normalize(url)?;
        if asmr != kikoeru::is_asmr(&url) {
            return Err("服务类型与服务器地址不符。".into());
        }
        let old = db
            .query_row(
                "SELECT id,path FROM library_roots WHERE type='kikoeru' AND
                (path=?1 OR (?2 AND asmr=1 AND preserve_history=1))
             ORDER BY path=?1 DESC,status!='removed' DESC,updated_at DESC LIMIT 1",
                params![url, asmr],
                |r| Ok((r.get::<_, u64>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?;
        let stamp = now();
        db.execute(
            "UPDATE library_roots SET status='removed',preserve_history=1,updated_at=?1
            WHERE type='kikoeru' AND asmr=?2 AND status!='removed' AND id!=?3",
            params![stamp, asmr, old.as_ref().map(|r| r.0).unwrap_or(0)],
        )?;
        if let Some((id, path)) = old {
            if path != url {
                rebind(db, id, &path, &url, true)?;
            }
        }
        let fallback = url::Url::parse(&url)?;
        let display = if name.trim().is_empty() {
            fallback.host_str().unwrap_or("Kikoeru")
        } else {
            name.trim()
        };
        let id: u64 = db.query_row(
            "INSERT INTO library_roots(type,path,name,asmr,last_seen_at,updated_at)
            VALUES ('kikoeru',?1,?2,?3,?4,?4)
            ON CONFLICT(path) DO UPDATE SET name=excluded.name,status='available',last_error=NULL,
             last_seen_at=excluded.last_seen_at,updated_at=excluded.updated_at,preserve_history=1
            WHERE type='kikoeru' RETURNING id",
            params![url, display, asmr, stamp],
            |r| r.get(0),
        )?;
        by_id(db, id)
    })
    .map_err(|e| e.to_string())
}

pub fn update_remote(db: &Connection, id: u64, url: &str) -> Result<Value, String> {
    write_remote(db, |db| {
        let next = kikoeru::normalize(url)?;
        let root = by_id(db, id)?;
        let old = required(&root["path"], 8192)?;
        if root["status"] == "removed"
            || root["type"] != "kikoeru"
            || kikoeru::is_asmr(old) != kikoeru::is_asmr(&next)
        {
            return Err("Kikoeru 来源不存在或类型不匹配。".into());
        }
        if old != next {
            db.execute(
                "DELETE FROM library_roots WHERE path=? AND type='kikoeru' AND status='removed'
                AND NOT EXISTS (SELECT 1 FROM works WHERE root_id=library_roots.id)",
                [&next],
            )?;
            rebind(db, id, old, &next, true)?;
        }
        mark_remote(db, id, None)?;
        by_id(db, id)
    })
    .map_err(|e| e.to_string())
}

pub fn mark_remote(db: &Connection, id: u64, reason: Option<&str>) -> Result<(), String> {
    db.execute("UPDATE library_roots SET status=CASE WHEN ?1 IS NULL THEN 'available' ELSE 'unreachable' END,
        last_error=?1,last_seen_at=CASE WHEN ?1 IS NULL THEN ?2 ELSE last_seen_at END,updated_at=?2
        WHERE id=?3 AND status!='removed'",params![reason,now(),id]).map(|_|()).map_err(|e|e.to_string())
}

pub(super) fn register_local(db: &Connection, path: &str, kind: &str, depth: u8) -> Fallible<u64> {
    let tx = db.unchecked_transaction()?;
    // A different grouping replaces every stable work ID during reconciliation.
    if tx
        .prepare(
            "SELECT 1 FROM library_roots r WHERE r.path=? AND r.type IN ('local','dlsite')
             AND r.depth<>? AND EXISTS (SELECT 1 FROM works WHERE root_id=r.id)",
        )?
        .exists(params![path, depth])?
    {
        let current = if depth == 0 {
            "主资料库"
        } else {
            "单部作品"
        };
        return Err(format!(
            "该文件夹已按「{current}」添加。更改层级前，请在「来源」中选择「移除索引」。移除后将丢失手动编辑的资料。"
        )
        .into());
    }
    let stamp = now();
    if kind == "dlsite" {
        tx.execute("UPDATE library_roots SET status='removed',updated_at=? WHERE type='dlsite' AND path!=?",
            params![stamp,path])?;
    }
    let name = Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(path);
    let id=tx.query_row("INSERT INTO library_roots(type,path,name,depth,updated_at) VALUES (?,?,?,?,?)
        ON CONFLICT(path) DO UPDATE SET depth=excluded.depth,type=excluded.type,status='available',
         updated_at=excluded.updated_at,last_error=NULL WHERE type IN ('local','dlsite') RETURNING id",
        params![kind,path,name,depth,stamp],|r|r.get(0))?;
    tx.commit()?;
    Ok(id)
}

pub(super) fn clear(core: &Core, db: &Connection, id: u64) -> Fallible<()> {
    let root = by_id(db, id)?;
    let tx = db.unchecked_transaction()?;
    tx.execute("DELETE FROM works WHERE root_id=?", [id])?;
    if matches!(root["type"].as_str(), Some("local" | "dlsite")) {
        // A subsequent picker grant may explicitly reuse this mount point.
        // Retain the previous identity to distinguish the original disk.
        tx.execute(
            "INSERT OR IGNORE INTO local_root_identity(root_id,token)
             SELECT root_id,'unknown' FROM local_source_conflicts WHERE root_id=?",
            [id],
        )?;
        tx.execute(
            "UPDATE local_root_identity SET cleared=1 WHERE root_id=?",
            [id],
        )?;
        let path = required(&root["path"], 32768)?;
        let prefix = format!(
            "{}{}",
            path.trim_end_matches(std::path::MAIN_SEPARATOR),
            std::path::MAIN_SEPARATOR
        );
        // Match a complete directory component, even for literal % and _.
        tx.execute(
            "DELETE FROM directory_cache WHERE path=?1 OR substr(path,1,length(?2))=?2",
            params![path, prefix],
        )?;
    }
    tx.execute(
        "UPDATE library_roots SET status='removed',preserve_history=0,updated_at=? WHERE id=?",
        params![now(), id],
    )?;
    tx.commit()?;
    if core.setting("library.rootPath") == root["path"] {
        core.set_setting("library.rootPath", &Value::Null)?;
    }
    Ok(())
}

fn redirected(path: &str, old: &str, next: &str, remote: bool) -> String {
    if remote {
        if let Some(suffix) = path.strip_prefix(old) {
            if suffix.is_empty() || suffix.starts_with(['/', '?']) {
                return format!("{next}{suffix}");
            }
        }
    } else if let Ok(suffix) = Path::new(path).strip_prefix(old) {
        if suffix.as_os_str().is_empty() {
            return next.to_string();
        }
        return Path::new(next).join(suffix).to_string_lossy().into_owned();
    }
    path.to_owned()
}

// Call only within a transaction. Rebinding a NAS mount or API route keeps work
// ids, favorites, collection entries and the most recent position on conflicts.
pub(crate) fn rebind(
    db: &Connection,
    id: u64,
    old: &str,
    next: &str,
    remote: bool,
) -> Fallible<()> {
    if old == next {
        return Ok(());
    }
    if db.execute(
        "UPDATE library_roots SET path=?,updated_at=? WHERE id=? AND path=?",
        params![next, now(), id, old],
    )? != 1
    {
        return Err("资料库路径已变化，请刷新。".into());
    }
    // Playback positions are keyed by URL. While a connection is removed,
    // scope its entire URL, including signed paths outside the API mount.
    // Favorites remain user-owned snapshots and never grant media access.
    let stash = remote && next.starts_with(kikoeru::REMOVED_ROOT_PREFIX);
    let restore = remote && old.starts_with(kikoeru::REMOVED_ROOT_PREFIX);
    let redirect = |path: &str| {
        if stash {
            format!("{next}/{path}")
        } else if restore {
            path.strip_prefix(old)
                .and_then(|s| s.strip_prefix('/'))
                .unwrap_or(path)
                .to_owned()
        } else {
            redirected(path, old, next, remote)
        }
    };
    let mut works = db.prepare("SELECT id,work_path,cover_path FROM works WHERE root_id=?")?;
    let mut media = db.prepare(
        "SELECT sort_order,path,stream_url,relative_path FROM media_files WHERE work_id=?",
    )?;
    let mut rewrite =
        db.prepare("UPDATE media_files SET path=?,stream_url=? WHERE work_id=? AND sort_order=?")?;
    let mut destination = db.prepare("SELECT 1 FROM playback_positions WHERE file_path=?")?;
    let mut move_position=db.prepare("INSERT INTO playback_positions(file_path,position_ms,duration_ms,updated_at)
          SELECT ?1,position_ms,duration_ms,updated_at FROM playback_positions WHERE file_path=?2
          ON CONFLICT(file_path) DO UPDATE SET position_ms=excluded.position_ms,duration_ms=excluded.duration_ms,
          updated_at=excluded.updated_at WHERE excluded.updated_at>=playback_positions.updated_at")?;
    // A separately selected child root can already point at this same track.
    // Require both the exact local path and a matching, unambiguous file ID.
    let mut shared = db.prepare(
        "SELECT m.work_id,m.relative_path FROM media_files m
         JOIN works w ON w.id=m.work_id JOIN readable_local_roots r ON r.id=w.root_id
         WHERE m.path=?1 AND m.work_id!=?2 AND m.type IN ('audio','video') AND w.source_type='local'",
    )?;
    let mut same_track = db.prepare(
        "SELECT 1 FROM local_work_identity i, json_each(i.tracks) t
         WHERE i.work_id=?1 AND t.value=?2
           AND t.key=(SELECT src.key FROM local_work_identity origin, json_each(origin.tracks) src
                      WHERE origin.work_id=?3 AND src.value=?4)",
    )?;
    let mut affected = std::collections::HashSet::new();
    let mut rows = works.query([id])?;
    while let Some(row) = rows.next()? {
        let work = row.get::<_, u64>(0)?;
        let base = row.get::<_, String>(1)?;
        let cover = row.get::<_, Option<String>>(2)?;
        db.execute(
            "UPDATE works SET work_path=?,cover_path=? WHERE id=?",
            params![redirect(&base), cover.as_deref().map(redirect), work],
        )?;
        let mut refresh = false;
        let mut files = media.query([work])?;
        while let Some(file) = files.next()? {
            let path = file.get::<_, String>(1)?;
            let changed = redirect(&path);
            let stream = file.get::<_, Option<String>>(2)?;
            rewrite.execute(params![
                changed,
                stream.as_deref().map(redirect),
                work,
                file.get::<_, u64>(0)?
            ])?;
            if path != changed {
                refresh = refresh || destination.exists([&changed])?;
                let moved = move_position.execute(params![changed, path])?;
                if !remote && moved != 0 {
                    let mut matches = shared.query(params![changed, work])?;
                    while let Some(row) = matches.next()? {
                        let other = row.get::<_, u64>(0)?;
                        // Do not walk two entire manifests for each checkpoint.
                        if !affected.contains(&other)
                            && same_track.exists(params![
                                other,
                                row.get_ref(1)?.as_str()?,
                                work,
                                file.get_ref(3)?.as_str()?
                            ])?
                        {
                            affected.insert(other);
                        }
                    }
                }
                db.execute("DELETE FROM playback_positions WHERE file_path=? AND NOT EXISTS(SELECT 1 FROM media_files WHERE path=?)",params![path,path])?;
            }
        }
        // A destination checkpoint can win the merge. Refresh both the
        // progress and the last track before the new paths become visible.
        if refresh {
            playback::progress(db, work)?;
        }
    }
    for work in affected {
        playback::progress(db, work)?;
    }
    if remote && !stash && !restore {
        let mut q=db.prepare("SELECT work_stable_id,remote_summary_json FROM work_favorites WHERE remote_summary_json IS NOT NULL AND json_extract(remote_summary_json,'$.id') LIKE ?")?;
        let mut rows = q.query([format!("kikoeru:root-{id}:%")])?;
        while let Some(row) = rows.next()? {
            let mut snapshot = decoded(row.get(1)?);
            files::map_urls(&mut snapshot, redirect);
            db.execute(
                "UPDATE work_favorites SET remote_summary_json=? WHERE work_stable_id=?",
                params![snapshot.to_string(), row.get::<_, String>(0)?],
            )?;
        }
    }
    Ok(())
}
