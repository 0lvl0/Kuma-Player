//! iOS may change the data-container UUID on upgrade while preserving every
//! file inside it. Only rebase existing grants under this app's own imports.
//! Never look up the old container or scan another app's documents.
use super::*;
use std::path::{MAIN_SEPARATOR as SEP, MAIN_SEPARATOR_STR};

pub(crate) fn restore(core: &Core) -> Fallible<usize> {
    let Some(bundle) = core.data_dir.file_name().and_then(|s| s.to_str()) else {
        return Ok(0);
    };
    // Rebased paths must use the same spelling as the scanner's database keys.
    let imports = scan::canonical(&core.data_dir)?.join("imports");
    if !imports.is_dir() || !is_bound_path(&imports) {
        return Ok(0);
    }
    let suffix = format!("{SEP}Library{SEP}Application Support{SEP}{bundle}{SEP}imports{SEP}");
    let target = |path: &str| -> Option<String> {
        if !Path::new(path).is_absolute() || Path::new(path).starts_with(&imports) {
            return None;
        }
        let (_, relative) = path.rsplit_once(&suffix)?;
        if relative
            .split(std::path::is_separator)
            .any(|s| matches!(s, "" | "." | ".."))
        {
            return None;
        }
        let next = imports.join(relative);
        if !next.starts_with(&imports) || !next.is_dir() || !is_bound_path(&next) {
            return None;
        }
        next.to_str().map(str::to_owned)
    };
    let db = lock(&core.db)?;
    let tx = db.unchecked_transaction()?;
    let roots = {
        let mut query = tx.prepare(
            "SELECT id,path,status='removed' FROM library_roots WHERE type='local'
             AND mount_url IS NULL AND mount_path IS NULL",
        )?;
        let rows = query.query_map([], |row| {
            Ok((
                row.get::<_, u64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, bool>(2)?,
            ))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut moved = 0;
    for (id, old, hidden) in roots {
        let Some(next) = target(&old) else { continue };
        if hidden && !imports::batch(Path::new(&next), &imports) {
            continue;
        }
        if tx
            .prepare_cached("SELECT 1 FROM library_roots WHERE path=?1")?
            .exists([&next])?
        {
            continue;
        }
        roots::rebind(&tx, id, &old, &next, false)?;
        if !hidden {
            roots::mark_remote(&tx, id, None)?;
        } else {
            // Older builds removed media rows on hide. Rebase their exact
            // position keys as well without making the root accessible.
            tx.execute(
                "UPDATE OR IGNORE playback_positions SET file_path=?2||substr(file_path,length(?1)+1)
                 WHERE substr(file_path,1,length(?1)+1)=?1||?3",
                params![old, next, MAIN_SEPARATOR_STR],
            )?;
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
    if let Some(next) = core.setting("library.rootPath").as_str().and_then(target) {
        if db
            .prepare(
                "SELECT 1 FROM library_roots WHERE path=?1 AND type='local' AND status!='removed'",
            )?
            .exists([&next])?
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
    fn only_existing_grants_inside_this_apps_imports_can_move() {
        let tmp = tempfile::tempdir().unwrap();
        let new = tmp.path().join("B").join(DATA);
        let root = new.join("imports");
        fs::create_dir_all(root.join("real")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(tmp.path(), root.join("out")).unwrap();
        let core = Core::open(new).unwrap();
        let old = scan::canonical(tmp.path()).unwrap().join("A");
        let dirs = [
            format!("{DATA}/imports/../imports/real"),
            format!("{DATA}/imports/out"),
            format!("{DATA}/imports/missing"),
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
        assert_eq!(restore(&core).unwrap(), 0);
    }
}
