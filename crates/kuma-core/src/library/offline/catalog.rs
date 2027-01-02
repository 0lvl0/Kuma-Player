use super::*;
use std::fs;

pub(super) fn owned_name(path: &Path) -> bool {
    path.file_stem()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        && classify(path).is_some()
}

// A replacement can appear while the transaction is in flight. Preserve both
// it and the staged copy until recovery can restore to an unoccupied name.
fn restore_removed(pending: PathBuf, target: &Path) -> Fallible<()> {
    match fs::symlink_metadata(target) {
        Ok(_) => return Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    let mut staged = tempfile::TempPath::try_from_path(pending)?;
    staged.disable_cleanup(true); // A failed restore must be retryable.
    match staged.persist_noclobber(target) {
        Ok(()) => Ok(()),
        Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(e.error.into()),
    }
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
        WHERE w.root_id=?1 AND f.path=?2
        UNION ALL SELECT 1 FROM offline_artwork a JOIN works w ON w.id=a.work_id
        WHERE w.root_id=?1 AND w.cover_path=?2",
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
                restore_removed(file.path(), &target)?;
            } else {
                let _ = fs::remove_file(file.path());
            }
        }
    }
    Ok(())
}

fn entries(db: &Connection, stable: &str) -> Fallible<Vec<IndexedFile>> {
    let mut query = db.prepare(
        "SELECT f.type,f.path,f.relative_path,f.size_bytes,f.duration_ms,f.remote_id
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
            remote_id: row.get(5)?,
            ..Default::default()
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

// Normal navigation only needs the indexed counts. No filesystem probes,
// paths, or per-album queries are needed for the grid.
pub(super) fn summary(core: &Core, db: &Connection) -> Fallible<Value> {
    let mut query = db.prepare(
        "SELECT w.*, COUNT(f.work_id) AS file_count,
         COALESCE(SUM(f.size_bytes),0) + COALESCE(a.size_bytes,0) AS bytes
         FROM works w JOIN library_roots r ON r.id=w.root_id
         LEFT JOIN offline_artwork a ON a.work_id=w.id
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
        let (entries, art) = {
            let db = lock(&core.db)?;
            let id = required(&work["id"], 512)?;
            (entries(&db, id)?, artwork(&db, id)?)
        };
        if entries.is_empty() {
            continue; // Removed since the initial snapshot.
        }
        let mut files = vec![];
        let mut counts = HashMap::new();
        let cover_bytes = art
            .filter(|f| present(&f.path, f.size))
            .map_or(0, |f| f.size);
        let mut bytes = cover_bytes;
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
                let mut item = json!({"relativePath":f.relative,"type":f.kind,"sizeBytes":f.size,"missing":missing});
                if let Some(id) = &f.remote_id {
                    item["mediaId"] = json!(id);
                }
                files.push(item);
            }
        }
        work["audioCount"] = json!(counts.get("audio").copied().unwrap_or_default());
        work["videoCount"] = json!(counts.get("video").copied().unwrap_or_default());
        work["imageCount"] = json!(counts.get("image").copied().unwrap_or_default());
        work["hasSubtitles"] = json!(counts.contains_key("subtitle"));
        if summary {
            albums.push(json!({"work":work,"fileCount":entries.len(),"sizeBytes":bytes,"missing":incomplete}));
        } else {
            albums.push(json!({"work":work,"files":files,"coverBytes":cover_bytes}));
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
) -> Fallible<(PathBuf, Vec<IndexedFile>, HashSet<String>)> {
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
    let saved = entries(&db, id)?;
    drop(db);
    // A partial repair must not discard other missing entries, even if the
    // download stops before the next file is published.
    let missing = saved
        .iter()
        .take_while(|_| !cancel.is_cancelled())
        .filter(|f| !present(&f.path, f.size))
        .map(|f| f.relative.clone())
        .collect();
    Ok((dir, saved, missing))
}

fn managed_root(db: &Connection, path: &str) -> Fallible<u64> {
    Ok(db.query_row(
        "SELECT r.id FROM library_roots r JOIN offline_roots o ON o.root_id=r.id
        WHERE r.path=? AND r.type='local' AND r.status!='removed'",
        [path],
        |r| r.get(0),
    )?)
}

// Only the generated basename is durable across mobile container moves.
fn artwork(db: &Connection, stable: &str) -> Fallible<Option<IndexedFile>> {
    let row = db.query_row(
        "SELECT w.work_path,a.name,a.size_bytes FROM offline_artwork a JOIN works w ON w.id=a.work_id
         JOIN offline_roots o ON o.root_id=w.root_id WHERE w.stable_id=?",
        [stable],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, u64>(2)?)),
    ).optional()?;
    let Some((base, name, size)) = row else {
        return Ok(None);
    };
    let file = Path::new(&name);
    if file.file_name() != Some(file.as_os_str())
        || !owned_name(file)
        || classify(file) != Some("image")
    {
        return Err("离线封面路径无效。".into());
    }
    Ok(Some(IndexedFile {
        path: Path::new(&base)
            .join(name)
            .to_str()
            .ok_or("离线目录无效。")?
            .into(),
        kind: "image".into(),
        size,
        ..Default::default()
    }))
}

pub(super) fn has_artwork(db: &Connection, stable: &str) -> Fallible<bool> {
    Ok(artwork(db, stable)?.is_some_and(|f| present(&f.path, f.size)))
}

pub(super) fn save_artwork(
    core: &Core,
    db: &Connection,
    stable: &str,
    bytes: &[u8],
) -> Fallible<()> {
    use std::io::Write;
    let dir = directory(core)?;
    if !is_bound_path(&dir) {
        return Err("离线目录已变化。".into());
    }
    let root = managed_root(db, dir.to_str().ok_or("离线目录无效。")?)?;
    let row: u64 = db
        .query_row(
            "SELECT id FROM works WHERE root_id=? AND stable_id=?
         AND EXISTS(SELECT 1 FROM media_files WHERE work_id=works.id)",
            params![root, stable],
            |r| r.get(0),
        )
        .optional()?
        .ok_or("离线作品不存在，请先下载音频或视频。")?;
    let ext = match image::guess_format(bytes)? {
        image::ImageFormat::Jpeg => "jpg",
        image::ImageFormat::Png => "png",
        _ => return Err("离线封面格式无效。".into()),
    };
    transfer::check_space(&dir, bytes.len() as u64)?;
    let name = format!("{}.{ext}", uuid::Uuid::new_v4().simple());
    let path = dir.join(&name);
    let mut temp = tempfile::Builder::new()
        .prefix(".kuma-part-")
        .tempfile_in(&dir)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "UPDATE works SET cover_path=? WHERE id=?",
        params![path.to_str().ok_or("离线目录无效。")?, row],
    )?;
    tx.execute(
        "INSERT INTO offline_artwork(work_id,name,size_bytes) VALUES(?,?,?)
         ON CONFLICT(work_id) DO UPDATE SET name=excluded.name,size_bytes=excluded.size_bytes",
        params![row, name, bytes.len()],
    )?;
    temp.into_temp_path().persist_noclobber(&path)?;
    if let Err(error) = tx.commit() {
        let _ = fs::remove_file(path);
        return Err(error.into());
    }
    Ok(())
}

fn index(
    db: &Connection,
    base: &str,
    stable: &str,
    work: &Value,
    files: &[IndexedFile],
    publishing: Option<&str>,
) -> Fallible<()> {
    let root = managed_root(db, base)?;
    // The new image is still in its temporary file until the index is ready.
    let art = artwork(db, stable)?.filter(|f| present(&f.path, f.size));
    let cover = art
        .iter()
        .chain(files)
        .find(|f| {
            f.kind == "image" && (publishing == Some(f.path.as_str()) || present(&f.path, f.size))
        })
        .map(|f| f.path.as_str());
    // Reordering or removing individual files must not reset the language.
    let language: Option<String> = db
        .query_row(
            "SELECT language FROM works WHERE stable_id=? AND root_id=?",
            params![stable, root],
            |row| row.get(0),
        )
        .optional()?;
    let row = files::store(
        db,
        files::Entry {
            id: stable,
            root,
            base,
            title: work["title"].as_str(),
            kind: "folder",
            language: language.as_deref().unwrap_or("unknown"),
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
    if work["metadataJson"].is_object() {
        details::save(db, row, &work["language"], &work["metadataJson"])?;
    }
    Ok(())
}

// Earlier downloads have no upstream media id. Keep all the other checks
// even when the ids match, and never migrate across a known replacement.
fn restore_repair_position(
    db: &Connection,
    dir: &Path,
    stable: &str,
    saved: &[IndexedFile],
    file: &IndexedFile,
) -> Fallible<()> {
    if !matches!(file.kind.as_str(), "audio" | "video")
        || file.size == 0
        || file.duration.unwrap_or_default() == 0
    {
        return Ok(());
    }
    let mut matches = saved.iter().filter(|f| f.relative == file.relative);
    let Some(old) = matches.next() else {
        return Ok(());
    };
    let path = Path::new(&old.path);
    if matches.next().is_some()
        || old.kind != file.kind
        || old.size != file.size
        || old.duration != file.duration
        || matches!((&old.remote_id, &file.remote_id), (Some(a), Some(b)) if a != b)
        || path.parent() != Some(dir)
        || !owned_name(path)
        || classify(path) != Some(&file.kind)
        || !matches!(fs::symlink_metadata(path), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    {
        return Ok(());
    }
    // Move before index() recomputes the card, in the same transaction as
    // publication. Never take another entry's checkpoint or overwrite one.
    db.execute(
        "UPDATE OR IGNORE playback_positions SET file_path=?1 WHERE file_path=?2
         AND (SELECT count(*) FROM media_files WHERE path=?2)=1
         AND EXISTS (SELECT 1 FROM media_files f JOIN works w ON w.id=f.work_id
         JOIN offline_roots o ON o.root_id=w.root_id
         WHERE f.path=?2 AND w.stable_id=?3 AND f.relative_path=?4)",
        params![file.path, old.path, stable, file.relative],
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
        tx.execute("INSERT INTO media_files(work_id,sort_order,type,path,relative_path,size_bytes,duration_ms,remote_id)
            VALUES(?,?,?,?,?,?,?,?)",params![row,saved.len(),file.kind,file.path,file.relative,file.size,file.duration,file.remote_id])?;
        tx.execute("UPDATE works SET audio_count=audio_count+(?1='audio'),video_count=video_count+(?1='video'),
            image_count=image_count+(?1='image'),has_subtitles=has_subtitles OR ?1='subtitle',
            cover_path=CASE WHEN ?1='image' THEN coalesce(cover_path,?2) ELSE cover_path END WHERE id=?3",
            params![file.kind,file.path,row])?;
        tx.execute("DELETE FROM file_search WHERE work_id=?", [row])?;
        saved.push(file);
    } else {
        // The download plan already skipped intact entries. A repair takes
        // the old row's place only when its new copy is ready to publish.
        restore_repair_position(&tx, &dir, stable, &saved, &file)?;
        saved.retain(|f| f.relative != file.relative);
        saved.push(file);
        saved.sort_by_key(rank);
        index(&tx, base, stable, work, &saved, path.to_str())?;
    }
    temp.persist_noclobber(&path)
        .map_err(|_| "保存文件失败，请检查可用空间。")?;
    if let Err(e) = tx.commit() {
        let _ = fs::remove_file(path);
        return Err(e.into());
    }
    Ok(saved)
}

// Never rename a replacement directory or follow a link, including a dangling
// one. A metadata failure must not be mistaken for an absent file.
fn check_entry_for_removal(
    path: &Path,
    kind: fn(&fs::Metadata) -> bool,
) -> Fallible<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if kind(&meta) && is_bound_path(path) => Ok(Some(meta)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        _ => Err("离线文件路径无效，未执行移除。".into()),
    }
}

fn matches_download(item: &IndexedFile) -> Fallible<bool> {
    Ok(
        check_entry_for_removal(Path::new(&item.path), fs::Metadata::is_file)?
            .is_some_and(|meta| meta.len() == item.size),
    )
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
    let (mut remove, keep): (Vec<_>, Vec<_>) = entries(&tx, stable)?
        .into_iter()
        .partition(|f| wanted.contains(f.relative.as_str()));
    if !stable.starts_with("local:offline:") || remove.len() != wanted.len() {
        return Err("离线文件已变化，请刷新后重试。".into());
    }
    if keep.is_empty() {
        if let Some(art) = artwork(&tx, stable)? {
            remove.push(art);
        }
    }
    let imports = dir.parent().ok_or("离线目录无效。")?;
    let on_disk = check_entry_for_removal(imports, fs::Metadata::is_dir)?.is_some()
        && check_entry_for_removal(&dir, fs::Metadata::is_dir)?.is_some();
    let mut index_only = HashSet::new();
    for item in &remove {
        let path = Path::new(&item.path);
        if path.parent() != Some(dir.as_path())
            || !owned_name(path)
            || classify(path) != Some(&item.kind)
        {
            return Err("离线文件路径无效，未执行移除。".into());
        }
        if on_disk && !matches_download(item)? {
            index_only.insert(item.path.as_str());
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
        index(&tx, base, stable, &work, &keep, None)?;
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
            if !on_disk {
                continue;
            }
            let name = Path::new(&item.path)
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("文件名无效。")?;
            let pending = dir.join(format!(".kuma-remove-{name}"));
            if check_entry_for_removal(&pending, fs::Metadata::is_file)?.is_some() {
                return Err("请重新打开应用以恢复上次操作。".into());
            }
            // A different size is shown as missing in the manager. Leave those
            // bytes at their original path, outside recovery's cleanup names.
            if index_only.contains(item.path.as_str()) || !matches_download(item)? {
                continue;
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
            restore_removed(pending, Path::new(original))?;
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
