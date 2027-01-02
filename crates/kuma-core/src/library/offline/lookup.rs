//! Online works and independently playable downloads keep separate identities.
//! Only an exact account-scoped lookup can borrow a downloaded file.
use super::*;

// Old downloads have no media id. A missing size in an upstream listing is
// also common. Neither permits ignoring a known mismatch in another field.
pub(super) fn compatible(
    kind: &str,
    size: u64,
    media_id: Option<&str>,
    incoming_kind: &str,
    track: &Value,
) -> bool {
    if kind != incoming_kind || size == 0 {
        return false;
    }
    if !track["sizeBytes"].is_null()
        && !track["sizeBytes"]
            .as_u64()
            .is_some_and(|n| n == 0 || n == size)
    {
        return false;
    }
    let incoming = if track["mediaId"].is_null() {
        &track["id"]
    } else {
        &track["mediaId"]
    };
    incoming.is_null()
        || required(incoming, 8192).is_ok_and(|id| media_id.is_none_or(|saved| saved == id))
}

/// Called under the catalog lock with a scope verified by the media gateway.
/// The caller must release the lock before checking the actual file.
pub(crate) fn playback_file(
    db: &Connection,
    scope: &str,
    work_id: &str,
    track: &Value,
) -> Option<OfflinePlaybackFile> {
    if scope.is_empty() || !work_id.starts_with("kikoeru:root-") {
        return None;
    }
    let relative = required(&track["relativePath"], 8192).ok()?;
    let kind = track["type"].as_str()?;
    if classify(Path::new(relative))? != kind {
        return None;
    }
    let mut statement = db
        .prepare_cached(
            "SELECT w.id, f.sort_order, f.path, f.size_bytes, f.type, f.remote_id, r.path
         FROM works w JOIN media_files f ON f.work_id=w.id
         JOIN offline_roots o ON o.root_id=w.root_id
         JOIN readable_local_roots a ON a.id=w.root_id
         JOIN library_roots r ON r.id=w.root_id
         WHERE w.stable_id=?1 AND f.relative_path=?2 AND w.source_type='local'
           AND r.type='local' AND w.work_path=r.path
         LIMIT 2",
        )
        .ok()?;
    let mut rows = statement
        .query(params![local_id(scope, work_id), relative])
        .ok()?;
    let row = rows.next().ok()??;
    let file = OfflinePlaybackFile {
        work: row.get(0).ok()?,
        slot: row.get(1).ok()?,
        path: row.get(2).ok()?,
        size: row.get(3).ok()?,
    };
    let root = Path::new(row.get_ref(6).ok()?.as_str().ok()?);
    let path = Path::new(&file.path);
    if !root.is_absolute()
        || !root.ends_with("imports/KumaOffline")
        || root
            .components()
            .any(|c| c == std::path::Component::ParentDir)
        || path.parent() != Some(root)
        || !catalog::owned_name(path)
        || classify(path)? != kind
        || !compatible(
            row.get_ref(4).ok()?.as_str().ok()?,
            file.size,
            row.get_ref(5).ok()?.as_str_or_null().ok()?,
            kind,
            track,
        )
        || rows.next().ok()?.is_some()
    {
        return None;
    }
    Some(file)
}

// Like the offline grid, cards only need indexed counts. Keep the account
// snapshot and the indexed lookup together, and return no names or paths.
pub(super) fn matches(db: &Connection, ids: &Value) -> Fallible<Value> {
    let ids = ids
        .as_array()
        .filter(|ids| ids.len() <= 256)
        .ok_or("无效的缓存查询批次。")?;
    let scopes = kikoeru::playback_scopes_in(db)?;
    let mut requested = HashMap::new();
    for id in ids {
        let work = required(id, 512)?;
        let Some(root) = work
            .strip_prefix("kikoeru:root-")
            .and_then(|s| s.split_once(':'))
            .and_then(|(root, _)| root.parse::<u64>().ok())
        else {
            continue;
        };
        if let Some(scope) = scopes.get(&root) {
            requested.insert(local_id(scope, work), work);
        }
    }
    if requested.is_empty() {
        return Ok(json!([]));
    }
    let mut query = db.prepare_cached(
        "SELECT wanted.value, w.stable_id,
           (SELECT COUNT(*) FROM media_files f WHERE f.work_id=w.id)
         FROM json_each(?) wanted JOIN works w ON w.stable_id=wanted.key
         JOIN offline_roots o ON o.root_id=w.root_id
         JOIN readable_local_roots r ON r.id=w.root_id
         WHERE w.source_type='local' ORDER BY w.id",
    )?;
    let mut result = Vec::new();
    let mut rows = query.query([serde_json::to_string(&requested)?])?;
    while let Some(row) = rows.next()? {
        let count = row.get::<_, u64>(2)?;
        if count > 0 {
            result.push(json!({"workId":row.get::<_,String>(0)?,
                "id":row.get::<_,String>(1)?,"fileCount":count}));
        }
    }
    Ok(Value::Array(result))
}
