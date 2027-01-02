//! The mobile picker owns one private folder per import. Keep the existing root
//! and its file identities when hiding it. Never operate on a renderer path.
use super::*;
use std::{collections::HashSet, fs};

const INVALID: &str = "无法核对本机导入的副本，未执行操作。";

// A broken link or a failed metadata query is not proof of a missing folder.
pub(super) fn checked_directory(path: &Path) -> Fallible<bool> {
    match fs::symlink_metadata(path) {
        Ok(info) if info.is_dir() && is_bound_path(path) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        _ => Err(INVALID.into()),
    }
}

pub(super) fn batch(path: &Path, storage: &Path) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    parent.parent() == Some(storage)
        && parent
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.len() == 32 && s.bytes().all(|c| c.is_ascii_hexdigit()))
        && path.file_name().is_some()
}

pub(super) fn annotate(core: &Core, db: &Connection, roots: &mut [Value]) -> Fallible<()> {
    let storage = scan::canonical(&core.data_dir)?.join("imports");
    let mut title = db
        .prepare_cached("SELECT title FROM works WHERE root_id=? AND work_kind='folder' LIMIT 1")?;
    for root in roots {
        let Some(dir) = root["path"].as_str().map(Path::new) else {
            continue;
        };
        if root["type"] == "local" && root["workDirectoryDepth"] == 0 && batch(dir, &storage) {
            if root["status"] == "removed"
                && root["workCount"].as_u64().is_some_and(|count| {
                    copy_present(&storage, dir)
                        .and_then(|present| can_forget(dir, present, count))
                        .unwrap_or(false)
                })
            {
                root["canForgetImport"] = json!(true);
            }
            root["imported"] = json!(true);
            if let Some(Some(name)) = title
                .query_row([index(&root["id"])?], |r| r.get::<_, Option<String>>(0))
                .optional()?
            {
                if !name.trim().is_empty() {
                    root["name"] = json!(name);
                }
            }
        }
    }
    Ok(())
}

pub(super) async fn manage(core: &Arc<Core>, payload: &Value) -> Fallible<Value> {
    let id = index(&payload["rootId"])?;
    let op = required(&payload["op"], 16)?.to_owned();
    let expected = payload["workCount"].as_u64();
    let rescan = with_catalog(core, move |core, db| update(core, db, id, &op, expected)).await?;
    if let Some((path, previous)) = rescan {
        let scanned = scan::start(core, &json!({"rootPath":path,"workDirectoryDepth":0})).await;
        if !matches!(scanned, Ok(ref s) if s["works"].as_array().is_some_and(|w| !w.is_empty())) {
            with_catalog(core, move |core, db| {
                let hidden = db.execute(
                    "UPDATE library_roots SET status='removed' WHERE id=?1
                     AND NOT EXISTS(SELECT 1 FROM works WHERE root_id=?1)",
                    [id],
                )?;
                if hidden > 0 && core.setting("library.rootPath") == path {
                    let restore = if previous == path {
                        Value::Null
                    } else {
                        previous
                    };
                    core.set_setting("library.rootPath", &restore)?;
                }
                Ok(())
            })
            .await?;
            return Err("未能重新读取导入文件，已保留原副本。".into());
        }
    }
    Ok(Value::Null)
}

fn update(
    core: &Core,
    db: &Connection,
    id: u64,
    op: &str,
    expected: Option<u64>,
) -> Fallible<Option<(String, Value)>> {
    if core.scan.busy()? {
        return Err("请等待扫描结束。".into());
    }
    let tx = db.unchecked_transaction()?;
    let (raw, removed, count): (String, bool, u64) = tx
        .query_row(
            "SELECT path,status='removed',(SELECT count(*) FROM works WHERE root_id=r.id)
         FROM library_roots r
         WHERE id=? AND type='local' AND depth=0 AND mount_url IS NULL AND mount_path IS NULL
         AND id NOT IN (SELECT root_id FROM offline_roots)",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|_| INVALID)?;
    let dir = Path::new(&raw);
    let storage = scan::canonical(&core.data_dir)?.join("imports");
    if !batch(dir, &storage) {
        return Err(INVALID.into());
    }
    let present = copy_present(&storage, dir)?;
    if op == "forget" && removed {
        // Recheck in the catalog transaction. Never turn an old confirmation
        // into a file deletion, even if the work has since been recovered.
        if expected != Some(count) || !can_forget(dir, present, count)? {
            return Err("来源状态已变化，请刷新后重试。".into());
        }
        let cleared = tx.execute(
            "DELETE FROM works WHERE root_id=? AND source_type='local' AND work_kind='folder' AND work_path=?",
            params![id, raw],
        )?;
        if cleared as u64 != count {
            return Err(INVALID.into());
        }
        clear_cache(&tx, dir)?;
        tx.execute("DELETE FROM library_roots WHERE id=?", [id])?;
        tx.commit()?;
        if core.setting("library.rootPath") == raw {
            core.set_setting("library.rootPath", &Value::Null)?;
        }
        return Ok(None);
    }
    if !present && op != "hide" {
        return Err(INVALID.into());
    }
    let mut rescan = false;
    match (op, removed) {
        ("hide", false) => {
            tx.execute("UPDATE library_roots SET status='removed',preserve_history=1,updated_at=? WHERE id=?",params![now(),id])?;
            if core.setting("library.rootPath") == raw {
                core.set_setting("library.rootPath", &Value::Null)?;
            }
        }
        ("restore", true) => {
            // Earlier builds discarded the index but kept the copy and its position keys.
            rescan = count == 0;
            let playable = if rescan {
                unindexed_media(dir)?
            } else {
                has_media(&tx, id, dir)?
            };
            if !playable {
                return Err("未找到完整的音视频副本，无法恢复。请核对文件后重新导入。".into());
            }
            tx.execute("UPDATE library_roots SET status='available',last_error=NULL,updated_at=? WHERE id=?",params![now(),id])?;
        }
        ("delete", true) => delete_copy(&tx, id, dir)?,
        _ => return Err("来源状态已变化，请刷新后重试。".into()),
    }
    tx.commit()?;
    if op == "delete" {
        let _ = fs::remove_dir(dir);
        if let Some(parent) = dir.parent() {
            let _ = fs::remove_dir(parent);
        }
    }
    // Scanning selects the folder before the first work is committed.
    Ok(rescan.then(|| (raw, core.setting("library.rootPath"))))
}

pub(super) fn copy_present(storage: &Path, dir: &Path) -> Fallible<bool> {
    for parent in [storage, dir.parent().ok_or(INVALID)?, dir] {
        if !checked_directory(parent)? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn can_forget(dir: &Path, present: bool, count: u64) -> Fallible<bool> {
    match count {
        0 => Ok(!present || !unindexed_media(dir)?),
        1 => Ok(!present),
        _ => Ok(false),
    }
}

pub(super) fn clear_cache(db: &Connection, dir: &Path) -> Fallible<()> {
    db.execute(
        "DELETE FROM directory_cache WHERE path=?1 OR (path>=?1||?2 AND path<?1||char(unicode(?2)+1))",
        params![dir.to_str(), std::path::MAIN_SEPARATOR_STR],
    )?;
    Ok(())
}

fn unindexed_media(dir: &Path) -> Fallible<bool> {
    let mut pending = vec![dir.to_owned()];
    while let Some(folder) = pending.pop() {
        if !checked_directory(&folder)? {
            return Err(INVALID.into());
        }
        for item in fs::read_dir(folder)? {
            let item = item?;
            let kind = item.file_type()?;
            if kind.is_dir() {
                pending.push(item.path());
            } else if !kind.is_file() {
                return Err(INVALID.into());
            } else if matches!(classify(&item.path()), Some("audio" | "video"))
                && item.metadata()?.len() > 0
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

// An old import has no manifest to compare. Do not let an artwork-only
// folder replace its playable work if a track disappears during recovery.
pub(super) fn verify_rescan(core: &Core, dir: &Path, files: &[files::IndexedFile]) -> Fallible<()> {
    if !files.iter().any(|f| {
        matches!(f.kind.as_str(), "audio" | "video")
            && f.size > 0
            && Path::new(&f.path).starts_with(dir)
    }) && batch(dir, &scan::canonical(&core.data_dir)?.join("imports"))
    {
        return Err("未找到完整的音视频副本，无法恢复。".into());
    }
    Ok(())
}

fn has_media(db: &Connection, id: u64, dir: &Path) -> Fallible<bool> {
    let mut query = db.prepare(
        "SELECT f.path, f.size_bytes FROM media_files f
        JOIN works w ON f.work_id=w.id WHERE w.root_id=? AND f.type IN ('audio','video')",
    )?;
    let mut media = query.query([id])?;
    while let Some(row) = media.next()? {
        let path = PathBuf::from(row.get::<_, String>(0)?);
        let size = row.get::<_, u64>(1)?;
        if size > 0
            && path.starts_with(dir)
            && is_bound_path(&path)
            && fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() == size)
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn delete_copy(db: &Connection, id: u64, dir: &Path) -> Fallible<()> {
    let mut query = db.prepare(
        "SELECT f.path FROM media_files f JOIN works w ON f.work_id=w.id WHERE w.root_id=?",
    )?;
    let files = query
        .query_map([id], |r| r.get::<_, String>(0).map(PathBuf::from))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    let mut expected_dirs = HashSet::new();
    if files.is_empty() {
        return Err(INVALID.into());
    }
    for path in &files {
        let relative = path.strip_prefix(dir).map_err(|_| INVALID)?;
        if classify(relative).is_none()
            || relative
                .components()
                .any(|part| !matches!(part, std::path::Component::Normal(_)))
        {
            return Err("请先恢复这份导入并核对文件，再移除副本。".into());
        }
        expected_dirs.extend(path.ancestors().skip(1).take_while(|p| *p != dir));
    }
    // Check every entry before deleting any. Only indexed files and their
    // empty parents belong to this operation, even on a retry.
    let mut present = Vec::new();
    let mut directories = vec![dir.to_owned()];
    let mut index = 0;
    while index < directories.len() {
        let folder = &directories[index];
        if !checked_directory(folder)? {
            return Err(INVALID.into());
        }
        for item in fs::read_dir(folder)? {
            let item = item?;
            let path = item.path();
            let kind = item.file_type()?;
            if kind.is_dir() && expected_dirs.contains(path.as_path()) {
                directories.push(path);
            } else if kind.is_file() && files.contains(&path) {
                present.push(path);
            } else {
                return Err(INVALID.into());
            }
        }
        index += 1;
    }
    for path in present {
        if !is_bound_path(&path) {
            return Err(INVALID.into());
        }
        fs::remove_file(path).map_err(|_| "副本未能全部删除，请重试。")?;
    }
    for path in directories.iter().skip(1).rev() {
        if !is_bound_path(path) {
            return Err(INVALID.into());
        }
        fs::remove_dir(path).map_err(|_| "副本未能全部删除，请重试。")?;
    }
    clear_cache(db, dir)?;
    db.execute("DELETE FROM work_favorites WHERE work_stable_id IN (SELECT stable_id FROM works WHERE root_id=?)", [id])?;
    db.execute("DELETE FROM collection_items WHERE work_stable_id IN (SELECT stable_id FROM works WHERE root_id=?)", [id])?;
    db.execute("DELETE FROM works WHERE root_id=?", [id])?;
    for path in files {
        db.execute(
            "DELETE FROM playback_positions WHERE file_path=?",
            [path.to_str()],
        )?;
    }
    db.execute("DELETE FROM library_roots WHERE id=?", [id])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn imported() -> (tempfile::TempDir, Arc<Core>, PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let base = temp
            .path()
            .canonicalize()
            .unwrap()
            .join("A/Library/Application Support/org.kuma");
        let core = Core::open(base.clone()).unwrap();
        let dir = base.join("imports/0123456789abcdef0123456789abcdef/song");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("song.wav"), b"abc").unwrap();
        (temp, core, dir)
    }

    async fn prepare(core: &Arc<Core>, dir: &Path) -> Value {
        allow_scan(core, dir).unwrap();
        let scan = core
            .dispatch(
                "library:scan",
                json!({"rootPath":dir,"workDirectoryDepth":0}),
            )
            .await
            .unwrap();
        let id = &scan["works"][0]["id"];
        core.dispatch(
            "library:updateWork",
            json!({"stableId":id,"title":"手工标题"}),
        )
        .await
        .unwrap();
        core.dispatch("favorite:set", json!({"id":id,"liked":true}))
            .await
            .unwrap();
        // Playback uses the scanner's absolute path, including its Windows prefix normalization.
        let indexed = Path::new(scan["rootPath"].as_str().unwrap());
        core.dispatch(
            "playback:saveState",
            json!({"filePath":indexed.join("song.wav"),"positionMs":4000,"durationMs":10000}),
        )
        .await
        .unwrap();
        id.clone()
    }
    async fn change(core: &Arc<Core>, op: &str) -> Result<Value, String> {
        core.dispatch("library:manageImport", json!({"op":op,"rootId":1}))
            .await
    }
    async fn forget(core: &Arc<Core>, count: u64) -> Result<Value, String> {
        core.dispatch(
            "library:manageImport",
            json!({"op":"forget","rootId":1,"workCount":count}),
        )
        .await
    }
    #[tokio::test]
    async fn hide_and_restore_import_in_place_after_upgrade() {
        let (temp, core, dir) = imported();
        let id = prepare(&core, &dir).await;
        let connection = core
            .dispatch("library:reconnectRoot", json!({"rootId":1}))
            .await
            .unwrap();
        assert_eq!(connection["root"]["imported"], true);
        assert!(change(&core, "delete").await.is_err());
        change(&core, "hide").await.unwrap();
        assert!(core
            .dispatch("library:workFiles", id.clone())
            .await
            .is_err());
        assert_eq!(fs::read(dir.join("song.wav")).unwrap(), b"abc");
        drop(core);
        fs::rename(temp.path().join("A"), temp.path().join("B")).unwrap();
        let core = Core::open(temp.path().join("B/Library/Application Support/org.kuma")).unwrap();
        ios_imports::restore(&core).unwrap();
        let roots = core
            .dispatch("library:listRoots", json!({"checkReachability":false}))
            .await
            .unwrap();
        assert_eq!(roots[0]["status"], "removed");
        assert_eq!(roots[0]["imported"], true);
        assert_eq!(roots[0]["name"], "手工标题");
        change(&core, "restore").await.unwrap();
        let works = core
            .dispatch("library:listWorks", Value::Null)
            .await
            .unwrap();
        assert_eq!(works[0]["title"], "手工标题");
        assert_eq!(works[0]["id"], id);
        assert_eq!(works[0]["progress"], 0.4);
        assert_eq!(
            core.dispatch("favorite:list", Value::Null).await.unwrap()[0]["id"],
            id
        );
    }
    #[tokio::test]
    async fn legacy_hidden_import_keeps_its_position_after_a_container_move() {
        let (temp, core, dir) = imported();
        let id = prepare(&core, &dir).await;
        // Old builds retained position keys but removed the indexed media on hide.
        roots::clear(&core, &core.db.lock().unwrap(), 1).unwrap();
        drop(core);
        fs::rename(temp.path().join("A"), temp.path().join("B")).unwrap();
        let core = Core::open(temp.path().join("B/Library/Application Support/org.kuma")).unwrap();
        ios_imports::restore(&core).unwrap();
        change(&core, "restore").await.unwrap();
        let works = core
            .dispatch("library:listWorks", Value::Null)
            .await
            .unwrap();
        assert_eq!(works[0]["id"], id);
        assert_eq!(works[0]["progress"], 0.4);
    }

    #[tokio::test]
    async fn recover_old_import_before_cleaning_only_known_files() {
        let (_tmp, core, dir) = imported();
        let id = prepare(&core, &dir).await;
        core.dispatch("collection:addWork", json!({"workId":id,"newName":"本机"}))
            .await
            .unwrap();
        assert!(core
            .dispatch("library:clearRootIndex", json!({"rootId":1}))
            .await
            .is_err());
        // Simulate a previous build which removed the index, keeping the copy.
        roots::clear(&core, &core.db.lock().unwrap(), 1).unwrap();
        assert!(change(&core, "delete").await.is_err());
        change(&core, "restore").await.unwrap();
        let works = core
            .dispatch("library:listWorks", Value::Null)
            .await
            .unwrap();
        assert_eq!(works[0]["id"], id);
        assert_eq!(works[0]["progress"], 0.4);
        assert_eq!(
            core.dispatch("collection:list", Value::Null).await.unwrap()[0]["workIds"],
            json!([id])
        );
        change(&core, "hide").await.unwrap();
        fs::write(dir.join("other.wav"), b"extra").unwrap();
        assert!(change(&core, "delete").await.is_err());
        assert!(dir.join("song.wav").is_file());
        fs::remove_file(dir.join("other.wav")).unwrap();
        fs::write(dir.join("song.wav"), b"").unwrap();
        assert!(change(&core, "restore").await.is_err());
        change(&core, "delete").await.unwrap();
        assert!(!dir.exists());
        assert_eq!(
            core.dispatch("collection:list", Value::Null).await.unwrap()[0]["workIds"],
            json!([])
        );
        assert_eq!(
            core.dispatch("favorite:list", Value::Null).await.unwrap(),
            json!([])
        );
        assert!(change(&core, "restore").await.is_err());
    }

    #[tokio::test]
    async fn missing_media_keeps_an_unindexed_import_hidden_until_retry() {
        let (_tmp, core, dir) = imported();
        fs::write(dir.join("cover.jpg"), b"art").unwrap();
        let id = prepare(&core, &dir).await;
        roots::clear(&core, &core.db.lock().unwrap(), 1).unwrap();
        fs::remove_file(dir.join("song.wav")).unwrap();
        assert!(change(&core, "restore").await.is_err());
        assert_eq!(
            core.dispatch("library:listWorks", Value::Null)
                .await
                .unwrap(),
            json!([])
        );
        assert_eq!(fs::read(dir.join("cover.jpg")).unwrap(), b"art");
        fs::write(dir.join("song.wav"), b"").unwrap();
        assert!(change(&core, "restore").await.is_err());
        let track = dir.join("song.wav");
        core.events(move |event, data| {
            if event == "library:scanProgress" && data["phase"] == "started" && data["batch"] == 2 {
                fs::remove_file(&track).unwrap();
            }
        });
        fs::write(dir.join("song.wav"), b"abc").unwrap();
        assert!(change(&core, "restore").await.is_err());
        fs::write(dir.join("song.wav"), b"abc").unwrap();
        change(&core, "restore").await.unwrap();
        let works = core
            .dispatch("library:listWorks", Value::Null)
            .await
            .unwrap();
        assert_eq!(works[0]["id"], id);
        assert_eq!(works[0]["progress"], 0.4);
    }

    #[tokio::test]
    async fn failed_legacy_reindex_keeps_the_previous_selection() {
        let (temp, core, dir) = imported();
        prepare(&core, &dir).await;
        roots::clear(&core, &core.db.lock().unwrap(), 1).unwrap();
        let other = temp.path().join("other");
        fs::create_dir(&other).unwrap();
        fs::write(other.join("song.wav"), b"other").unwrap();
        prepare(&core, &other).await;
        let selected = core.setting("library.rootPath");
        core.db
            .lock()
            .unwrap()
            .execute_batch(
                "CREATE TEMP TRIGGER fail_import BEFORE INSERT ON works
             BEGIN SELECT RAISE(ABORT,'index write failed'); END;",
            )
            .unwrap();
        assert!(change(&core, "restore").await.is_err());
        assert_eq!(core.setting("library.rootPath"), selected);
        assert_eq!(fs::read(dir.join("song.wav")).unwrap(), b"abc");
        core.db
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER fail_import;")
            .unwrap();
        change(&core, "restore").await.unwrap();
    }

    #[tokio::test]
    async fn lost_picker_batches_remain_manageable_after_an_ios_upgrade() {
        for state in ["active", "hidden", "legacy"] {
            let (temp, core, dir) = imported();
            prepare(&core, &dir).await;
            if state == "hidden" {
                change(&core, "hide").await.unwrap();
            } else if state == "legacy" {
                roots::clear(&core, &core.db.lock().unwrap(), 1).unwrap();
            }
            let saved = temp.path().join("saved");
            fs::rename(dir.parent().unwrap(), &saved).unwrap();
            drop(core);
            fs::rename(temp.path().join("A"), temp.path().join("B")).unwrap();
            let core =
                Core::open(temp.path().join("B/Library/Application Support/org.kuma")).unwrap();
            assert_eq!(ios_imports::restore(&core).unwrap(), 1);
            let root = roots::by_id(&core.db.lock().unwrap(), 1).unwrap();
            if state == "active" {
                assert_eq!(root["status"], "unreachable");
                change(&core, "hide").await.unwrap();
            } else {
                assert_eq!(root["status"], "removed");
            }
            let roots = core
                .dispatch("library:listRoots", json!({"checkReachability":false}))
                .await
                .unwrap();
            assert_eq!(roots[0]["imported"], true);
            assert_eq!(roots[0]["canForgetImport"], true);
            assert!(change(&core, "forget").await.is_err());
            forget(&core, u64::from(state != "legacy")).await.unwrap();
            assert_eq!(fs::read(saved.join("song/song.wav")).unwrap(), b"abc");
        }
    }

    #[tokio::test]
    async fn missing_indexed_batch_needs_explicit_confirmation_and_a_fresh_check() {
        let (temp, core, dir) = imported();
        prepare(&core, &dir).await;
        let indexed_song = scan::canonical(&dir.join("song.wav")).unwrap();
        let batch = dir.parent().unwrap();
        let saved = temp.path().join("saved");
        fs::rename(batch, &saved).unwrap();
        assert!(forget(&core, 1).await.is_err());
        change(&core, "hide").await.unwrap();
        let roots = core
            .dispatch("library:listRoots", json!({"checkReachability":false}))
            .await
            .unwrap();
        assert_eq!(roots[0]["canForgetImport"], true);
        assert!(forget(&core, 0).await.is_err());
        assert!(change(&core, "delete").await.is_err());
        fs::rename(&saved, batch).unwrap();
        assert!(forget(&core, 1).await.is_err());
        change(&core, "restore").await.unwrap();
        change(&core, "hide").await.unwrap();
        fs::rename(batch, &saved).unwrap();
        forget(&core, 1).await.unwrap();
        assert!(roots::by_id(&core.db.lock().unwrap(), 1).is_err());
        assert_eq!(fs::read(saved.join("song/song.wav")).unwrap(), b"abc");
        assert_eq!(
            core.db
                .lock()
                .unwrap()
                .query_row(
                    "SELECT position_ms FROM playback_positions WHERE file_path=?",
                    [indexed_song.to_str().unwrap()],
                    |r| r.get::<_, u64>(0)
                )
                .unwrap(),
            4000
        );
    }

    #[tokio::test]
    async fn forget_only_discards_an_unrecoverable_unindexed_record() {
        let (temp, core, dir) = imported();
        prepare(&core, &dir).await;
        change(&core, "hide").await.unwrap();
        assert!(forget(&core, 0).await.is_err());
        change(&core, "restore").await.unwrap();
        roots::clear(&core, &core.db.lock().unwrap(), 1).unwrap();
        assert!(forget(&core, 0).await.is_err());
        let other = temp.path().join("other");
        fs::create_dir(&other).unwrap();
        fs::write(other.join("song.wav"), b"other").unwrap();
        let other_id = prepare(&core, &other).await;
        let selected = core.setting("library.rootPath");
        fs::write(dir.join("cover.jpg"), b"keep").unwrap();
        fs::remove_file(dir.join("song.wav")).unwrap();
        let list = core
            .dispatch("library:listRoots", json!({"checkReachability":false}))
            .await
            .unwrap();
        let lost = list
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == 1)
            .unwrap();
        assert_eq!(lost["canForgetImport"], true);
        // A file restored after the dialog opened must block a stale confirmation.
        fs::write(dir.join("song.wav"), b"back").unwrap();
        assert!(forget(&core, 0).await.is_err());
        fs::write(dir.join("song.wav"), b"").unwrap();
        assert!(change(&core, "delete").await.is_err());
        assert!(change(&core, "unknown").await.is_err());
        forget(&core, 0).await.unwrap();
        assert_eq!(fs::read(dir.join("cover.jpg")).unwrap(), b"keep");
        assert!(dir.join("song.wav").is_file());
        assert_eq!(core.setting("library.rootPath"), selected);
        let works = core
            .dispatch("library:listWorks", Value::Null)
            .await
            .unwrap();
        assert_eq!(works[0]["id"], other_id);
        assert!(roots::by_id(&core.db.lock().unwrap(), 1).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn forget_distinguishes_a_lost_batch_from_a_broken_link() {
        let (temp, core, dir) = imported();
        prepare(&core, &dir).await;
        roots::clear(&core, &core.db.lock().unwrap(), 1).unwrap();
        let batch = dir.parent().unwrap();
        fs::rename(batch, temp.path().join("saved")).unwrap();
        std::os::unix::fs::symlink(temp.path().join("missing"), batch).unwrap();
        assert!(forget(&core, 0).await.is_err());
        fs::remove_file(batch).unwrap();
        forget(&core, 0).await.unwrap();
        assert_eq!(
            fs::read(temp.path().join("saved/song/song.wav")).unwrap(),
            b"abc"
        );
    }

    #[tokio::test]
    async fn refuses_user_folder_and_links() {
        let (temp, core, dir) = imported();
        #[cfg(not(unix))]
        let _ = dir;
        let path = temp.path().join("own");
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("song.wav"), b"original").unwrap();
        prepare(&core, &path).await;
        assert!(change(&core, "hide").await.is_err());
        core.dispatch("library:clearRootIndex", json!({"rootId":1}))
            .await
            .unwrap();
        assert!(change(&core, "delete").await.is_err());
        assert_eq!(fs::read(dir.join("song.wav")).unwrap(), b"abc");
        #[cfg(unix)]
        {
            prepare(&core, &dir).await;
            core.dispatch("library:manageImport", json!({"op":"hide","rootId":2}))
                .await
                .unwrap();
            fs::remove_file(dir.join("song.wav")).unwrap();
            std::os::unix::fs::symlink(path.join("song.wav"), dir.join("song.wav")).unwrap();
            assert!(core
                .dispatch("library:manageImport", json!({"op":"delete","rootId":2}))
                .await
                .is_err());
        }
        assert_eq!(fs::read(path.join("song.wav")).unwrap(), b"original");
    }
}
