//! The mobile picker owns one flat folder per import. Keep the existing root
//! and its file identities when hiding it. Never operate on a renderer path.
use super::*;
use std::{collections::HashSet, fs};

const INVALID: &str = "无法核对本机导入的副本，未执行操作。";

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
        if root["type"] == "local"
            && root["workDirectoryDepth"] == 0
            && root["path"]
                .as_str()
                .is_some_and(|p| batch(Path::new(p), &storage))
        {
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
    let rescan = with_catalog(core, move |core, db| update(core, db, id, &op)).await?;
    if let Some(path) = rescan {
        let scanned = scan::start(core, &json!({"rootPath":path,"workDirectoryDepth":0})).await;
        if !matches!(scanned, Ok(ref s) if s["works"].as_array().is_some_and(|w| !w.is_empty())) {
            with_catalog(core, move |core, db| {
                let hidden = db.execute(
                    "UPDATE library_roots SET status='removed' WHERE id=?1
                     AND NOT EXISTS(SELECT 1 FROM works WHERE root_id=?1)",
                    [id],
                )?;
                if hidden > 0 && core.setting("library.rootPath") == path {
                    core.set_setting("library.rootPath", &Value::Null)?;
                }
                Ok(())
            })
            .await?;
            return Err("未能重新读取导入文件，已保留原副本。".into());
        }
    }
    Ok(Value::Null)
}

fn update(core: &Core, db: &Connection, id: u64, op: &str) -> Fallible<Option<String>> {
    if core.scan.busy()? {
        return Err("请等待扫描结束。".into());
    }
    let tx = db.unchecked_transaction()?;
    let (raw, removed): (String, bool) = tx
        .query_row(
            "SELECT path,status='removed' FROM library_roots
         WHERE id=? AND type='local' AND depth=0 AND mount_url IS NULL AND mount_path IS NULL
         AND id NOT IN (SELECT root_id FROM offline_roots)",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| INVALID)?;
    let dir = Path::new(&raw);
    let storage = scan::canonical(&core.data_dir)?.join("imports");
    if !batch(dir, &storage) || !is_bound_path(dir) || !dir.is_dir() {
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
            rescan = !tx
                .prepare("SELECT 1 FROM works WHERE root_id=?")?
                .exists([id])?;
            if !rescan && !has_media(&tx, id, dir)? {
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
    Ok(rescan.then_some(raw))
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
        if path.parent() == Some(dir)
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
    if files.is_empty()
        || files
            .iter()
            .any(|p| p.parent() != Some(dir) || classify(p).is_none())
    {
        return Err("请先恢复这份导入并核对文件，再移除副本。".into());
    }
    // Preflight the whole directory. Never recursively remove a batch or
    // follow links. A retry can finish after a partial filesystem failure.
    let mut present = Vec::new();
    for item in fs::read_dir(dir)? {
        let item = item?;
        if !files.contains(&item.path()) || !item.file_type()?.is_file() {
            return Err(INVALID.into());
        }
        present.push(item.path());
    }
    for path in present {
        fs::remove_file(path).map_err(|_| "副本未能全部删除，请重试。")?;
    }
    db.execute("DELETE FROM directory_cache WHERE path=?", [dir.to_str()])?;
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
