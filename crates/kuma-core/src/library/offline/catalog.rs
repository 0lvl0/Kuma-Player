use super::*;
use std::fs;

fn owned_name(path: &Path) -> bool {
    path.file_stem()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        && classify(path).is_some()
}

// A kill during removal can happen on either side of the SQLite commit.
// The index determines whether the moved file must be restored or discarded.
pub(crate) fn recover(core: &Core) -> Fallible<()> {
    let dir = directory(core)?;
    if !dir.is_dir() || !is_bound_path(&dir) {
        return Ok(());
    }
    let db = lock(&core.db)?;
    let Ok(root) = managed_root(&db, dir.to_str().ok_or("离线目录无效。")?) else {
        return Ok(());
    };
    let mut referenced = db.prepare(
        "SELECT 1 FROM media_files f JOIN works w ON w.id=f.work_id
        WHERE w.root_id=? AND f.path=?",
    )?;
    for file in fs::read_dir(&dir)?.flatten() {
        if !file.file_type()?.is_file() {
            continue;
        }
        let name = file.file_name();
        let Some(name) = name.to_str() else { continue };
        if name.starts_with(".kuma-part-") {
            let _ = fs::remove_file(file.path());
        } else if let Some(original) = name.strip_prefix(".kuma-remove-") {
            let target = dir.join(original);
            if !owned_name(&target) {
                continue;
            }
            if referenced.exists(params![root, target.to_str()])? {
                if !target.try_exists()? {
                    fs::rename(file.path(), target)?;
                }
            } else {
                let _ = fs::remove_file(file.path());
            }
        }
    }
    Ok(())
}

fn entries(db: &Connection, stable: &str) -> Fallible<Vec<IndexedFile>> {
    let mut query = db.prepare(
        "SELECT f.type,f.path,f.relative_path,f.size_bytes,f.duration_ms
         FROM media_files f JOIN works w ON w.id=f.work_id
         JOIN offline_roots o ON o.root_id=w.root_id
         WHERE w.stable_id=? ORDER BY f.sort_order",
    )?;
    let rows = query.query_map([stable], |row| {
        Ok(IndexedFile {
            kind: row.get(0)?,
            path: row.get(1)?,
            relative: row.get(2)?,
            size: row.get(3)?,
            duration: row.get(4)?,
            ..Default::default()
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

// Normal navigation only needs the indexed counts. No filesystem probes,
// paths, or per-album queries are needed for the grid.
pub(super) fn summary(core: &Core, db: &Connection) -> Fallible<Value> {
    let mut query = db.prepare(
        "SELECT w.*, COUNT(f.work_id) AS file_count, COALESCE(SUM(f.size_bytes),0) AS bytes
         FROM works w JOIN library_roots r ON r.id=w.root_id
         LEFT JOIN media_files f ON f.work_id=w.id
         WHERE w.root_id IN (SELECT root_id FROM offline_roots) AND r.status!='removed'
         GROUP BY w.id ORDER BY w.id DESC",
    )?;
    let rows = query.query_map([], |row| {
        Ok(json!({
            "work": files::card(core, row)?,
            "fileCount": row.get::<_, u64>("file_count")?,
            "sizeBytes": row.get::<_, u64>("bytes")?,
        }))
    })?;
    Ok(Value::Array(rows.collect::<rusqlite::Result<_>>()?))
}

// A manual refresh checks every album. Management and download selection
// check just one. Never hold the shared catalog lock during filesystem I/O.
pub(super) fn list(core: &Core, filter: Option<String>, summary: bool) -> Fallible<Value> {
    let works = {
        let db = lock(&core.db)?;
        let mut sql = "SELECT w.* FROM works w JOIN library_roots r ON r.id=w.root_id
            WHERE w.root_id IN (SELECT root_id FROM offline_roots) AND r.status!='removed'"
            .to_owned();
        if filter.is_some() {
            sql.push_str(" AND w.stable_id=?1");
        }
        sql.push_str(" ORDER BY w.id DESC");
        let mut query = db.prepare(&sql)?;
        let rows = query.query_map(rusqlite::params_from_iter(filter.iter()), |row| {
            files::card(core, row)
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut albums = vec![];
    for mut work in works {
        let entries = {
            let db = lock(&core.db)?;
            entries(&db, required(&work["id"], 512)?)?
        };
        if entries.is_empty() {
            continue; // Removed since the initial snapshot.
        }
        let mut files = vec![];
        let mut counts = HashMap::new();
        let mut bytes = 0u64;
        let mut incomplete = false;
        for f in &entries {
            let missing = !present(&f.path, f.size);
            if missing {
                incomplete = true;
            } else {
                bytes = bytes.saturating_add(f.size);
                *counts.entry(f.kind.as_str()).or_insert(0) += 1;
            }
            if !summary {
                files.push(json!({"relativePath":f.relative,"type":f.kind,"sizeBytes":f.size,"missing":missing}));
            }
        }
        work["audioCount"] = json!(counts.get("audio").copied().unwrap_or_default());
        work["videoCount"] = json!(counts.get("video").copied().unwrap_or_default());
        work["imageCount"] = json!(counts.get("image").copied().unwrap_or_default());
        work["hasSubtitles"] = json!(counts.contains_key("subtitle"));
        if summary {
            albums.push(json!({"work":work,"fileCount":entries.len(),"sizeBytes":bytes,"missing":incomplete}));
        } else {
            albums.push(json!({"work":work,"files":files}));
        }
    }
    if summary {
        return Ok(Value::Array(albums));
    }
    Ok(json!({"albums":albums,"availableBytes":transfer::available(&core.data_dir)}))
}

pub(super) fn prepare(
    core: &Core,
    id: &str,
    cancel: &CancellationToken,
) -> Fallible<(PathBuf, Vec<IndexedFile>)> {
    let dir = directory(core)?;
    for component in [dir.parent().ok_or("离线目录无效。")?, &dir] {
        if !component.exists() {
            fs::create_dir(component)?;
        }
        if !is_bound_path(component) || !component.is_dir() {
            return Err("离线目录已变化。".into());
        }
    }
    let base = dir.to_str().ok_or("离线目录无效。")?;
    let db = lock(&core.db)?;
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "INSERT OR IGNORE INTO library_roots(type,path,name,depth,updated_at)
        VALUES('local',?,'离线下载',1,?)",
        params![base, now()],
    )?;
    if tx.changes() > 0 {
        tx.execute(
            "INSERT INTO offline_roots(root_id) VALUES(?)",
            [tx.last_insert_rowid()],
        )?;
    }
    managed_root(&tx, base)?;
    tx.commit()?;
    let mut saved = entries(&db, id)?;
    drop(db);
    saved.retain(|f| !cancel.is_cancelled() && present(&f.path, f.size));
    Ok((dir, saved))
}

fn managed_root(db: &Connection, path: &str) -> Fallible<u64> {
    Ok(db.query_row(
        "SELECT r.id FROM library_roots r JOIN offline_roots o ON o.root_id=r.id
        WHERE r.path=? AND r.type='local' AND r.status!='removed'",
        [path],
        |r| r.get(0),
    )?)
}

fn index(
    db: &Connection,
    base: &str,
    stable: &str,
    work: &Value,
    files: &[IndexedFile],
) -> Fallible<()> {
    let root = managed_root(db, base)?;
    let cover = files
        .iter()
        .find(|f| f.kind == "image")
        .map(|f| f.path.as_str());
    let row = files::store(
        db,
        files::Entry {
            id: stable,
            root,
            base,
            title: work["title"].as_str(),
            kind: "folder",
            language: "unknown",
            rj: work["rjCode"].as_str().filter(|s| metadata::valid(s)),
            cover,
            remote: None,
            files,
        },
        false,
    )?;
    db.execute(
        "UPDATE works SET cover_path=?1,creator=coalesce(creator,?2),
        metadata_json=coalesce(metadata_json,'{}') WHERE id=?3",
        params![
            cover,
            work["creator"].as_str().filter(|s| s.len() <= 2048),
            row
        ],
    )?;
    Ok(())
}

pub(super) struct PendingFile {
    pub file: IndexedFile,
    pub temp: tempfile::TempPath,
}

pub(super) fn commit(
    core: &Core,
    db: &Connection,
    stable: &str,
    work: &Value,
    mut saved: Vec<IndexedFile>,
    pending: PendingFile,
    order: &HashMap<String, usize>,
) -> Fallible<Vec<IndexedFile>> {
    let PendingFile { mut file, temp } = pending;
    let dir = directory(core)?;
    if !is_bound_path(&dir) || temp.parent() != Some(dir.as_path()) {
        return Err("离线目录已变化。".into());
    }
    // Only the allow-listed extension survives. Track names and directories
    // from the server stay in SQLite and never become filesystem components.
    let ext = Path::new(&file.relative)
        .extension()
        .and_then(|s| s.to_str())
        .ok_or("文件类型无效。")?;
    let path = dir.join(format!(
        "{}.{}",
        uuid::Uuid::new_v4().simple(),
        ext.to_ascii_lowercase()
    ));
    file.path = path.to_str().ok_or("本机文件名无效。")?.to_owned();
    let tx = db.unchecked_transaction()?;
    let base = dir.to_str().ok_or("离线目录无效。")?;
    let rank = |f: &IndexedFile| order.get(&f.relative).copied().unwrap_or(usize::MAX);
    // Avoid rewriting every prior file for each sequential track. Only a
    // first item or an insertion into an earlier position needs a new order.
    if saved.last().is_some_and(|last| rank(last) < rank(&file)) && work["append"] == true {
        let row: u64 = tx.query_row(
            "SELECT id FROM works WHERE stable_id=? AND root_id=?",
            params![stable, managed_root(&tx, base)?],
            |r| r.get(0),
        )?;
        tx.execute("INSERT INTO media_files(work_id,sort_order,type,path,relative_path,size_bytes,duration_ms)
            VALUES(?,?,?,?,?,?,?)",params![row,saved.len(),file.kind,file.path,file.relative,file.size,file.duration])?;
        tx.execute("UPDATE works SET audio_count=audio_count+(?1='audio'),video_count=video_count+(?1='video'),
            image_count=image_count+(?1='image'),has_subtitles=has_subtitles OR ?1='subtitle',
            cover_path=CASE WHEN ?1='image' THEN coalesce(cover_path,?2) ELSE cover_path END WHERE id=?3",
            params![file.kind,file.path,row])?;
        tx.execute("DELETE FROM file_search WHERE work_id=?", [row])?;
        saved.push(file);
    } else {
        saved.push(file);
        saved.sort_by_key(rank);
        index(&tx, base, stable, work, &saved)?;
    }
    temp.persist_noclobber(&path)
        .map_err(|_| "保存文件失败，请检查可用空间。")?;
    if let Err(e) = tx.commit() {
        let _ = fs::remove_file(path);
        return Err(e.into());
    }
    Ok(saved)
}

pub(super) fn remove(core: &Core, db: &Connection, p: &Value) -> Fallible<Value> {
    let stable = required(&p["id"], 512)?;
    let paths = p["paths"]
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or("请选择需要移除的文件。")?;
    let wanted: HashSet<_> = paths
        .iter()
        .map(|path| required(path, 8192))
        .collect::<Fallible<_>>()?;
    let dir = directory(core)?;
    let base = dir.to_str().ok_or("离线目录无效。")?;
    let tx = db.unchecked_transaction()?;
    let root = managed_root(&tx, base)?;
    let (remove, keep): (Vec<_>, Vec<_>) = entries(&tx, stable)?
        .into_iter()
        .partition(|f| wanted.contains(f.relative.as_str()));
    if !stable.starts_with("local:offline:") || remove.len() != wanted.len() || !is_bound_path(&dir)
    {
        return Err("离线文件已变化，请刷新后重试。".into());
    }
    for item in &remove {
        let path = Path::new(&item.path);
        if path.parent() != Some(dir.as_path())
            || !owned_name(path)
            || classify(path) != Some(&item.kind)
            || (path.exists() && !is_bound_path(path))
        {
            return Err("离线文件路径无效，未执行移除。".into());
        }
    }
    if keep.is_empty() {
        tx.execute(
            "DELETE FROM works WHERE root_id=? AND stable_id=?",
            params![root, stable],
        )?;
    } else {
        let work = tx.query_row(
            "SELECT title,creator,rj_code FROM works WHERE root_id=? AND stable_id=?",
            params![root, stable],
            |r| {
                Ok(json!({"title":r.get::<_,Option<String>>(0)?,
            "creator":r.get::<_,Option<String>>(1)?,"rjCode":r.get::<_,Option<String>>(2)?}))
            },
        )?;
        index(&tx, base, stable, &work, &keep)?;
    }
    // Rename inside our own directory first. If an open file cannot be moved
    // (e.g. Windows) or the transaction fails, put previous names back.
    let mut moved = Vec::new();
    let result = (|| -> Fallible<()> {
        for item in &remove {
            tx.execute(
                "DELETE FROM playback_positions WHERE file_path=?",
                [&item.path],
            )?;
            let name = Path::new(&item.path)
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("文件名无效。")?;
            let pending = dir.join(format!(".kuma-remove-{name}"));
            if pending.try_exists()? {
                return Err("请重新打开应用以恢复上次操作。".into());
            }
            match fs::rename(&item.path, &pending) {
                Ok(()) => moved.push((pending, &item.path)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(_) => return Err("文件正在使用，请停止播放后再移除。".into()),
            }
        }
        tx.commit()?;
        Ok(())
    })();
    if let Err(e) = result {
        for (pending, original) in moved {
            fs::rename(pending, original)?;
        }
        return Err(e);
    }
    let mut failed = false;
    for (pending, _) in moved {
        failed |= fs::remove_file(pending).is_err();
    }
    if failed {
        return Err("部分文件正在使用，将在重启后重试清理。".into());
    }
    Ok(Value::Null)
}
