//! iOS may change the data-container UUID on upgrade while preserving every
//! file inside it. Only rebase existing grants under this app's own imports.
//! Never look up the old container or scan another app's documents.
use super::*;
use std::path::{MAIN_SEPARATOR as SEP, MAIN_SEPARATOR_STR};

// An older build could create a fresh store in the new container during
// download preparation, before rebasing the real albums. Only an unused
// marker from that step may yield its path. No filesystem entries are removed.
fn release_empty_placeholder(db: &Connection, owner: u64, next: &str) -> Fallible<bool> {
    if !std::fs::read_dir(next).is_ok_and(|mut entries| entries.next().is_none()) {
        return Ok(false);
    }
    let cleared = db.execute(
        "DELETE FROM library_roots AS r WHERE path=?1 AND id>?2 AND type='local'
         AND depth=1 AND name='离线下载' AND status='available' AND asmr=0 AND preserve_history=1
         AND mount_url IS NULL AND mount_path IS NULL AND last_error IS NULL
         AND last_scanned_at IS NULL AND last_seen_at IS NULL
         AND id IN (SELECT root_id FROM offline_roots)
         AND EXISTS (SELECT 1 FROM works WHERE root_id=?2 AND stable_id LIKE 'local:offline:%')
         AND NOT EXISTS (SELECT 1 FROM works WHERE root_id=r.id)
         AND id NOT IN (SELECT root_id FROM local_root_identity)
         AND id NOT IN (SELECT root_id FROM local_source_conflicts)
         AND id NOT IN (SELECT root_id FROM local_work_aliases)
         AND id NOT IN (SELECT root_id FROM kikoeru_routes)
         AND NOT EXISTS (SELECT 1 FROM directory_cache WHERE path=?1 OR (path>=?1||?3 AND path<?1||char(unicode(?3)+1)))
         AND NOT EXISTS (SELECT 1 FROM playback_positions WHERE file_path>=?1||?3 AND file_path<?1||char(unicode(?3)+1))
         AND NOT EXISTS (SELECT 1 FROM media_files WHERE path>=?1||?3 AND path<?1||char(unicode(?3)+1))",
        params![next, owner, MAIN_SEPARATOR_STR],
    )?;
    Ok(cleared == 1)
}

pub(crate) fn restore(core: &Core) -> Fallible<usize> {
    let Some(bundle) = core.data_dir.file_name().and_then(|s| s.to_str()) else {
        return Ok(0);
    };
    // Rebased paths must use the same spelling as the scanner's database keys.
    let imports = scan::canonical(&core.data_dir)?.join("imports");
    let Ok(has_imports) = imports::checked_directory(&imports) else {
        return Ok(0);
    };
    let suffix = format!("{SEP}Library{SEP}Application Support{SEP}{bundle}{SEP}imports{SEP}");
    let target = |path: &str, offline: bool| -> Option<(String, bool)> {
        if !Path::new(path).is_absolute() || Path::new(path).starts_with(&imports) {
            return None;
        }
        let (container, relative) = path.rsplit_once(&suffix)?;
        if container.is_empty()
            || path
                .split(std::path::is_separator)
                .skip(1)
                .any(|s| matches!(s, "" | "." | ".."))
            || offline != (relative == "KumaOffline")
        {
            return None;
        }
        let next = imports.join(relative);
        if !next.starts_with(&imports) {
            return None;
        }
        let picker = imports::batch(&next, &imports);
        let present = if picker {
            imports::copy_present(&imports, &next).ok()?
        } else {
            has_imports && imports::checked_directory(&next).ok()?
        };
        // A missing private store can still have an index. Only move metadata
        // so an explicit repair or removal reaches the original rows.
        if !present && !offline && !picker {
            return None;
        }
        Some((next.to_str()?.to_owned(), present))
    };
    let db = lock(&core.db)?;
    let tx = db.unchecked_transaction()?;
    let roots = {
        let mut query = tx.prepare(
            "SELECT id,path,status='removed',depth=1 AND id IN (SELECT root_id FROM offline_roots),
             depth=0 AND id NOT IN (SELECT root_id FROM offline_roots)
             FROM library_roots WHERE type='local'
             AND mount_url IS NULL AND mount_path IS NULL",
        )?;
        let rows = query.query_map([], |row| {
            Ok((
                row.get::<_, u64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, bool>(2)?,
                row.get::<_, bool>(3)?,
                row.get::<_, bool>(4)?,
            ))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut moved = 0;
    let offline_roots = roots.iter().filter(|root| root.3).count();
    for (id, old, hidden, offline, single) in roots {
        let Some((next, present)) = target(&old, offline) else {
            continue;
        };
        if (hidden || (!present && !offline))
            && (!single || !imports::batch(Path::new(&next), &imports))
        {
            continue;
        }
        if tx
            .prepare_cached("SELECT 1 FROM library_roots WHERE path=?1")?
            .exists([&next])?
        {
            if !offline
                || !present
                || offline_roots != 2
                || !release_empty_placeholder(&tx, id, &next)?
            {
                continue;
            }
        } else if offline && offline_roots != 1 {
            continue;
        }
        roots::rebind(&tx, id, &old, &next, false)?;
        if hidden {
            // Older builds removed media rows on hide. Rebase their exact
            // position keys as well without making the root accessible.
            tx.execute(
                "UPDATE OR IGNORE playback_positions SET file_path=?2||substr(file_path,length(?1)+1)
                 WHERE substr(file_path,1,length(?1)+1)=?1||?3",
                params![old, next, MAIN_SEPARATOR_STR],
            )?;
        } else if present || !offline {
            roots::mark_remote(&tx, id, (!present).then_some("本机导入目录已缺失。"))?;
        }
        // Directory manifests embed absolute paths. Drop only those under the
        // moved root, avoiding SQL wildcard interpretation of folder names.
        tx.execute(
            "DELETE FROM directory_cache WHERE path=?1
             OR (path>=?1||?2 AND path<?1||char(unicode(?2)+1))",
            params![old, MAIN_SEPARATOR_STR],
        )?;
        moved += 1;
    }
    tx.commit()?;
    // Preferences live in a second database. Also repair an interrupted launch
    // that committed the catalog transaction before updating this pointer.
    // If the old grant still exists, this destination belongs to another root.
    let selected = core.setting("library.rootPath");
    if let Some((next, _)) = selected.as_str().and_then(|path| target(path, false)) {
        if db
            .prepare(
                "SELECT 1 FROM library_roots WHERE path=?1 AND type='local' AND status!='removed'
                 AND NOT EXISTS (SELECT 1 FROM library_roots WHERE path=?2)",
            )?
            .exists(params![next, selected.as_str()])?
        {
            core.set_setting("library.rootPath", &json!(next))?;
        }
    }
    Ok(moved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    const DATA: &str = "Library/Application Support/org.kumaplayer.mobile";

    #[tokio::test]
    async fn container_upgrade_keeps_identity_artwork_and_position() {
        let tmp = tempfile::tempdir().unwrap();
        let base = scan::canonical(tmp.path()).unwrap();
        let old = base.join("A").join(DATA);
        let rel = "imports/0123456789abcdef0123456789abcdef/测试_100%";
        let album = old.join(rel);
        fs::create_dir_all(album.join("art")).unwrap();
        fs::write(album.join("music.mp3"), b"test").unwrap();
        fs::write(album.join("art").join("cover.jpg"), b"cover").unwrap();
        let core = Core::open(old).unwrap();
        super::super::allow_scan(&core, &album).unwrap();
        let result = core
            .dispatch(
                "library:scan",
                json!({"rootPath":album,"workDirectoryDepth":0}),
            )
            .await
            .unwrap();
        let id = result["works"][0]["id"].clone();
        let indexed = Path::new(result["rootPath"].as_str().unwrap());
        let sibling = indexed.with_file_name("测试_100% other").join("art");
        core.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO directory_cache VALUES (?, '1', '[]')",
                [sibling.to_str().unwrap()],
            )
            .unwrap();
        core.dispatch(
            "playback:saveState",
            json!({"filePath":indexed.join("music.mp3"),"positionMs":42000,"durationMs":60000}),
        )
        .await
        .unwrap();
        core.dispatch("favorite:set", json!({"id":id,"liked":true}))
            .await
            .unwrap();
        drop(core);
        fs::rename(base.join("A"), base.join("B")).unwrap();
        let new = base.join("B").join(DATA);
        let core = Core::open(new.clone()).unwrap();
        // iOS runs the first restore during Core::open.
        #[cfg(not(target_os = "ios"))]
        assert_eq!(restore(&core).unwrap(), 1);
        assert_eq!(restore(&core).unwrap(), 0);
        let moved = scan::canonical(&new.join(rel)).unwrap();
        assert_eq!(core.setting("library.rootPath"), json!(moved));
        let files = core
            .dispatch("library:workFiles", id.clone())
            .await
            .unwrap();
        assert!(files["mediaFiles"]
            .as_array()
            .unwrap()
            .iter()
            .all(|f| Path::new(f["path"].as_str().unwrap()).is_file()));
        let state = core
            .dispatch("playback:getState", json!(moved.join("music.mp3")))
            .await
            .unwrap();
        assert_eq!(state["positionMs"], 42000);
        let db = core.db.lock().unwrap();
        let cached: Vec<String> = db
            .prepare("SELECT path FROM directory_cache")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(cached, [sibling.to_str().unwrap()]);
        assert!(db
            .prepare("SELECT 1 FROM work_favorites WHERE work_stable_id=?")
            .unwrap()
            .exists([id.as_str().unwrap()])
            .unwrap());
        let cover: String = db
            .query_row("SELECT cover_path FROM works", [], |r| r.get(0))
            .unwrap();
        assert_eq!(Path::new(&cover), moved.join("art").join("cover.jpg"));
    }

    #[test]
    fn occupied_destination_does_not_steal_the_selected_root() {
        let tmp = tempfile::tempdir().unwrap();
        let base = scan::canonical(tmp.path()).unwrap().join("B").join(DATA);
        let next = base.join("imports/0123456789abcdef0123456789abcdef/album");
        fs::create_dir_all(&next).unwrap();
        let old = scan::canonical(tmp.path())
            .unwrap()
            .join("A")
            .join(DATA)
            .join("imports/0123456789abcdef0123456789abcdef/album")
            .to_string_lossy()
            .replace('/', MAIN_SEPARATOR_STR);
        let next = scan::canonical(&next).unwrap();
        let core = Core::open(base).unwrap();
        {
            let db = core.db.lock().unwrap();
            roots::register_local(&db, &old, "local", 0).unwrap();
            roots::register_local(&db, next.to_str().unwrap(), "local", 0).unwrap();
        }
        core.set_setting("library.rootPath", &json!(old)).unwrap();
        assert_eq!(restore(&core).unwrap(), 0);
        assert_eq!(core.setting("library.rootPath"), json!(old));

        // A prior launch committed the catalog change but missed the preference.
        core.db
            .lock()
            .unwrap()
            .execute("DELETE FROM library_roots WHERE path=?", [&old])
            .unwrap();
        assert_eq!(restore(&core).unwrap(), 0);
        assert_eq!(core.setting("library.rootPath"), json!(next));
    }

    #[test]
    #[cfg(unix)]
    fn missing_offline_directory_requires_its_own_grant_and_a_safe_destination() {
        let tmp = tempfile::tempdir().unwrap();
        let base = scan::canonical(tmp.path()).unwrap().join("B").join(DATA);
        let imports = base.join("imports");
        let next = imports.join("KumaOffline");
        let core = Core::open(base).unwrap();
        let old = format!("/A/{DATA}/imports/KumaOffline");
        let id = roots::register_local(&core.db.lock().unwrap(), &old, "local", 1).unwrap();
        assert_eq!(restore(&core).unwrap(), 0);
        core.db
            .lock()
            .unwrap()
            .execute("INSERT INTO offline_roots VALUES(?)", [id])
            .unwrap();
        std::os::unix::fs::symlink(tmp.path().join("missing"), &imports).unwrap();
        assert_eq!(restore(&core).unwrap(), 0);
        fs::remove_file(&imports).unwrap();
        fs::create_dir(&imports).unwrap();
        std::os::unix::fs::symlink(tmp.path().join("missing"), &next).unwrap();
        assert_eq!(restore(&core).unwrap(), 0);
        fs::remove_file(&next).unwrap();
        fs::write(&next, b"keep").unwrap();
        assert_eq!(restore(&core).unwrap(), 0);
        assert_eq!(fs::read(&next).unwrap(), b"keep");
        fs::remove_file(&next).unwrap();
        roots::register_local(&core.db.lock().unwrap(), next.to_str().unwrap(), "local", 1)
            .unwrap();
        assert_eq!(restore(&core).unwrap(), 0);
        let path: String = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT path FROM library_roots WHERE id=?", [id], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(path, old);
    }

    #[test]
    fn only_existing_grants_inside_this_apps_imports_can_move() {
        let tmp = tempfile::tempdir().unwrap();
        let new = tmp.path().join("B").join(DATA);
        let root = new.join("imports");
        fs::create_dir_all(root.join("real")).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(tmp.path(), root.join("out")).unwrap();
            std::os::unix::fs::symlink(tmp.path().join("gone"), root.join("a".repeat(32))).unwrap();
        }
        let core = Core::open(new).unwrap();
        let old = scan::canonical(tmp.path()).unwrap().join("A");
        let dirs = [
            format!("{DATA}/imports/../imports/real"),
            format!("{DATA}/imports/out"),
            format!("{DATA}/imports/missing"),
            #[cfg(unix)]
            format!("{DATA}/imports/{}/lost", "a".repeat(32)),
            format!("../b/{DATA}/imports/{}/lost", "b".repeat(32)),
            "Library/Application Support/other/imports/real".into(),
            "elsewhere/imports/real".into(),
        ];
        for dir in dirs {
            let dir = old
                .join(dir)
                .to_string_lossy()
                .replace('/', MAIN_SEPARATOR_STR);
            roots::register_local(&core.db.lock().unwrap(), &dir, "local", 0).unwrap();
        }
        let ordinary = old
            .join(format!("{DATA}/imports/{}/lost", "c".repeat(32)))
            .to_string_lossy()
            .replace('/', MAIN_SEPARATOR_STR);
        roots::register_local(&core.db.lock().unwrap(), &ordinary, "local", 1).unwrap();
        assert_eq!(restore(&core).unwrap(), 0);
    }
}
