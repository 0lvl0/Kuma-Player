use super::*;

fn add_album(core: &Core, id: &str, path: &str) -> String {
    add_file(core, id, path, b"1234", None)
}

fn add_file(core: &Core, id: &str, path: &str, bytes: &[u8], duration: Option<u64>) -> String {
    let (dir, saved, _) = catalog::prepare(core, id, &CancellationToken::new()).unwrap();
    let db = lock(&core.db).unwrap();
    let temp = tempfile::NamedTempFile::new_in(&dir)
        .unwrap()
        .into_temp_path();
    std::fs::write(&temp, bytes).unwrap();
    let file = IndexedFile {
        kind: classify(Path::new(path)).unwrap().into(),
        size: bytes.len() as u64,
        duration,
        relative: path.into(),
        ..Default::default()
    };
    let files = catalog::commit(
        core,
        &db,
        id,
        &json!({"title": "雨夜"}),
        saved,
        catalog::PendingFile { file, temp },
        &HashMap::new(),
    )
    .unwrap();
    files.into_iter().find(|f| f.relative == path).unwrap().path
}

#[cfg(unix)]
#[tokio::test]
async fn ios_can_remove_or_repair_downloads_after_container_and_directory_loss() {
    use std::fs;
    for (lose_imports, prepared) in [(false, false), (true, false), (false, true)] {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let data = "Library/Application Support/org.kuma.test";
        let core = Core::open(base.join("A").join(data)).unwrap();
        let id = local_id("test", "offline");
        let original = add_album(&core, &id, "01.mp3");
        let dir = directory(&core).unwrap();
        let missing = if lose_imports {
            dir.parent().unwrap()
        } else {
            &dir
        };
        let removed = base.join("removed");
        let saved = removed.join(Path::new(&original).strip_prefix(missing).unwrap());
        fs::rename(missing, &removed).unwrap();
        drop(core);
        fs::rename(base.join("A"), base.join("B")).unwrap();
        let core = Core::open(base.join("B").join(data)).unwrap();
        if prepared {
            // An older build already tried to download again, creating an
            // empty offline root in B without rebinding A's indexed work.
            let (dir, _, _) = catalog::prepare(&core, &id, &CancellationToken::new()).unwrap();
            let unknown = dir.join("other");
            fs::write(&unknown, b"keep").unwrap();
            assert_eq!(super::super::ios_imports::restore(&core).unwrap(), 0);
            assert_eq!(fs::read(&unknown).unwrap(), b"keep");
            fs::remove_file(unknown).unwrap();

            // An empty directory alone is insufficient if a new album has
            // already claimed the destination, even when its bytes are gone.
            let other = local_id("test", "other");
            let extra = add_album(&core, &other, "other.mp3");
            fs::rename(extra, base.join("unrelated")).unwrap();
            assert_eq!(super::super::ios_imports::restore(&core).unwrap(), 0);
            dispatch(
                &core,
                json!({"op":"remove","id":other,"paths":["other.mp3"]}),
            )
            .await
            .unwrap();
            assert_eq!(fs::read(base.join("unrelated")).unwrap(), b"1234");
        }
        assert_eq!(super::super::ios_imports::restore(&core).unwrap(), 1);
        assert_eq!(super::super::ios_imports::restore(&core).unwrap(), 0);
        assert_eq!(directory(&core).unwrap().exists(), prepared);
        let list = dispatch(&core, json!({"op":"list","workId":id}))
            .await
            .unwrap();
        assert_eq!(list["albums"][0]["files"][0]["missing"], true);
        if lose_imports {
            dispatch(&core, json!({"op":"remove","id":id,"paths":["01.mp3"]}))
                .await
                .unwrap();
        }
        let next = add_album(&core, &id, "01.mp3");
        assert!(Path::new(&next).starts_with(directory(&core).unwrap()));
        assert_eq!(fs::read(next).unwrap(), b"1234");
        assert_eq!(fs::read(saved).unwrap(), b"1234");
    }
}

#[tokio::test]
async fn grid_reads_index_and_explicit_checks_detect_damaged_offline_files() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    let first = local_id("test", "first");
    let second = local_id("test", "second");
    let damaged = add_album(&core, &first, "private-track.mp3");
    add_album(&core, &second, "second.mp3");
    std::fs::write(damaged, b"short").unwrap();

    let grid = dispatch(&core, json!({"op":"summary"})).await.unwrap();
    assert_eq!(grid.as_array().unwrap().len(), 2);
    assert_eq!(grid[0]["work"]["id"], second);
    assert_eq!(grid[1]["work"]["id"], first);
    assert_eq!(grid[1]["work"]["audioCount"], 1);
    assert_eq!(grid[1]["fileCount"], 1);
    assert_eq!(grid[1]["sizeBytes"], 4);
    assert!(grid[1].get("files").is_none());
    assert!(grid[1].get("missing").is_none());
    assert!(!grid.to_string().contains("private-track"));

    let detail = dispatch(&core, json!({"op":"list","workId":first}))
        .await
        .unwrap();
    assert_eq!(detail["albums"].as_array().unwrap().len(), 1);
    assert_eq!(detail["albums"][0]["work"]["id"], first);
    assert_eq!(detail["albums"][0]["files"][0]["missing"], true);
    assert_eq!(detail["albums"][0]["work"]["audioCount"], 0);

    let verified = dispatch(&core, json!({"op":"summary","verify":true}))
        .await
        .unwrap();
    assert_eq!(verified[0]["missing"], false);
    assert_eq!(verified[0]["sizeBytes"], 4);
    assert_eq!(verified[1]["missing"], true);
    assert_eq!(verified[1]["sizeBytes"], 0);
    assert_eq!(verified[1]["fileCount"], 1);
    assert_eq!(verified[1]["work"]["audioCount"], 0);
    assert!(verified[1].get("files").is_none());
    assert!(!verified.to_string().contains("private-track"));
}

#[tokio::test]
async fn an_offline_id_never_bypasses_root_membership() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    let id = local_id("test", "removed");
    add_album(&core, &id, "removed.mp3");
    for sql in [
        "UPDATE library_roots SET status='removed'",
        "DELETE FROM offline_roots; UPDATE library_roots SET status='available'",
    ] {
        lock(&core.db).unwrap().execute_batch(sql).unwrap();
        let detail = dispatch(&core, json!({"op":"list","workId":id}))
            .await
            .unwrap();
        assert_eq!(detail["albums"], json!([]));
        for verify in [false, true] {
            let grid = dispatch(&core, json!({"op":"summary","verify":verify}))
                .await
                .unwrap();
            assert_eq!(grid, json!([]));
        }
    }
}

#[tokio::test]
async fn repair_never_overwrites_unknown_bytes_at_a_damaged_path() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    let id = local_id("test", "damaged");
    let old = add_album(&core, &id, "01.mp3");
    std::fs::write(&old, b"unrelated").unwrap();
    let replacement = add_album(&core, &id, "01.mp3");

    assert_eq!(std::fs::read(&old).unwrap(), b"unrelated");
    assert_eq!(std::fs::read(replacement).unwrap(), b"1234");
    let grid = dispatch(&core, json!({"op":"summary","verify":true}))
        .await
        .unwrap();
    assert_eq!(grid[0]["fileCount"], 1);
    assert_eq!(grid[0]["missing"], false);
}

#[tokio::test]
async fn removing_missing_rows_preserves_different_bytes_through_restart_and_repair() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    let id = local_id("test", "changed");
    let changed = add_album(&core, &id, "A/01.mp3");
    let intact = add_album(&core, &id, "B/01.mp3");
    let missing = add_album(&core, &id, "C/01.mp3");
    std::fs::write(&changed, b"unrelated").unwrap();
    std::fs::remove_file(missing).unwrap();

    let list = dispatch(&core, json!({"op":"list","workId":id}))
        .await
        .unwrap();
    assert_eq!(list["albums"][0]["files"][0]["missing"], true);
    let remove = json!({"op":"remove","id":id,"paths":["A/01.mp3","B/01.mp3","C/01.mp3"]});
    dispatch(&core, remove).await.unwrap();
    assert!(!Path::new(&intact).exists());
    assert_eq!(std::fs::read(&changed).unwrap(), b"unrelated");
    drop(core);

    let core = Core::open(dir.path().into()).unwrap();
    let list = dispatch(&core, json!({"op":"list","workId":id}))
        .await
        .unwrap();
    assert_eq!(list["albums"], json!([]));
    let replacement = add_album(&core, &id, "A/01.mp3");
    assert_eq!(std::fs::read(replacement).unwrap(), b"1234");
    assert_eq!(std::fs::read(changed).unwrap(), b"unrelated");
}

#[tokio::test]
async fn removal_never_moves_a_directory_that_replaced_a_missing_track() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    let id = local_id("test", "directory");
    let intact = add_album(&core, &id, "00.mp3");
    let old = add_album(&core, &id, "01.mp3");
    std::fs::remove_file(&old).unwrap();
    std::fs::create_dir(&old).unwrap();
    let note = Path::new(&old).join("note");
    std::fs::write(&note, b"unrelated").unwrap();
    assert!(dispatch(
        &core,
        json!({"op":"remove","id":id,"paths":["00.mp3","01.mp3"]})
    )
    .await
    .is_err());
    assert_eq!(std::fs::read(intact).unwrap(), b"1234");
    assert_eq!(std::fs::read(&note).unwrap(), b"unrelated");
    let grid = dispatch(&core, json!({"op":"summary","verify":true}))
        .await
        .unwrap();
    assert_eq!(grid[0]["fileCount"], 2);
    assert_eq!(grid[0]["missing"], true);
}

#[tokio::test]
async fn removed_storage_directory_allows_clearing_only_the_selected_missing_rows() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    let id = local_id("test", "missing-root");
    let old = add_album(&core, &id, "01.mp3");
    add_album(&core, &id, "02.mp3");
    let storage = directory(&core).unwrap();
    let moved = dir.path().join("moved-aside");
    std::fs::rename(&storage, &moved).unwrap();
    let remove = json!({"op":"remove","id":id,"paths":["01.mp3"]});
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&moved, &storage).unwrap();
        assert!(dispatch(&core, remove.clone()).await.is_err());
        std::fs::remove_file(&storage).unwrap();
    }
    dispatch(&core, remove).await.unwrap();
    assert!(!storage.exists());
    let detail = dispatch(&core, json!({"op":"list","workId":id}))
        .await
        .unwrap();
    let files = &detail["albums"][0]["files"];
    assert_eq!(files.as_array().unwrap().len(), 1);
    assert_eq!(files[0]["relativePath"], "02.mp3");
    assert_eq!(files[0]["missing"], true);
    assert_eq!(
        std::fs::read(moved.join(Path::new(&old).file_name().unwrap())).unwrap(),
        b"1234"
    );
}

#[tokio::test]
async fn missing_artwork_does_not_hide_the_next_downloaded_cover() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    let id = local_id("test", "artwork");
    add_album(&core, &id, "01.mp3");
    let unavailable = add_album(&core, &id, "a.jpg");
    std::fs::remove_file(unavailable).unwrap();
    let available = add_album(&core, &id, "b.jpg");
    let cover: String = lock(&core.db)
        .unwrap()
        .query_row(
            "SELECT cover_path FROM works WHERE stable_id=?",
            [&id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(cover, available);
}

#[tokio::test]
async fn repair_migrates_only_a_matching_missing_tracks_position() {
    for (case, bytes, duration) in [
        ("same", b"1234".as_slice(), Some(10000)),
        ("size", b"short", Some(10000)),
        ("duration", b"1234", Some(9000)),
        ("unknown", b"1234", None),
        ("occupied", b"1234", Some(10000)),
        ("other-account", b"1234", Some(10000)),
        ("other-folder", b"1234", Some(10000)),
        ("shared", b"1234", Some(10000)),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().into()).unwrap();
        let id = local_id("one", "work");
        let old = add_file(&core, &id, "01.mp3", b"1234", Some(10000));
        let state = core
            .dispatch(
                "playback:saveState",
                json!({
                    "filePath":old,"positionMs":5000,"durationMs":10000
                }),
            )
            .await
            .unwrap();
        assert_eq!(state["ok"], true);
        if case == "occupied" {
            std::fs::write(&old, b"unrelated").unwrap();
        } else {
            std::fs::remove_file(&old).unwrap();
        }
        if case == "shared" {
            let other = add_album(&core, &local_id("other", "work"), "shared.mp3");
            lock(&core.db)
                .unwrap()
                .execute(
                    "UPDATE media_files SET path=? WHERE path=?",
                    params![old, other],
                )
                .unwrap();
        }
        let id = if case == "other-account" {
            local_id("two", "work")
        } else {
            id
        };
        let path = if case == "other-folder" {
            "B/01.mp3"
        } else {
            "01.mp3"
        };
        let new = add_file(&core, &id, path, bytes, duration);
        let state = core
            .dispatch("playback:getState", json!(new))
            .await
            .unwrap();
        let album = dispatch(&core, json!({"op":"list","workId":id}))
            .await
            .unwrap();
        let work = &album["albums"][0]["work"];
        let previous = lock(&core.db)
            .unwrap()
            .prepare("SELECT 1 FROM playback_positions WHERE file_path=?")
            .unwrap()
            .exists([&old])
            .unwrap();
        if case == "same" {
            assert_eq!(state["positionMs"], 5000);
            assert_eq!(work["progress"], 0.5);
            assert_eq!(work["lastPlayedRelativePath"], "01.mp3");
            assert!(!previous);
        } else {
            assert!(state.is_null() && previous, "{case}");
        }
    }
}

#[tokio::test]
async fn failed_batch_cannot_roll_back_over_a_new_file() {
    use rusqlite::functions::FunctionFlags;
    use std::fs;
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    let id = local_id("test", "rollback");
    let first = add_album(&core, &id, "01.mp3");
    let second = add_album(&core, &id, "02.mp3");
    {
        let db = lock(&core.db).unwrap();
        // Only the second DELETE fires. By then the first file was moved aside.
        db.execute(
            "INSERT INTO playback_positions VALUES (?,1,4,'test')",
            [&second],
        )
        .unwrap();
        let target = first.clone();
        db.create_scalar_function("replace_first", 0, FunctionFlags::SQLITE_UTF8, move |_| {
            fs::write(&target, b"unrelated").unwrap();
            Ok(1)
        })
        .unwrap();
        db.execute_batch(
            "CREATE TEMP TRIGGER fail_remove BEFORE DELETE ON playback_positions
            BEGIN SELECT replace_first(); SELECT RAISE(ABORT,'test error'); END;",
        )
        .unwrap();
    }
    let remove = json!({"op":"remove","id":id,"paths":["01.mp3","02.mp3"]});
    assert!(dispatch(&core, remove).await.is_err());
    assert_eq!(fs::read(&first).unwrap(), b"unrelated");
    assert_eq!(fs::read(&second).unwrap(), b"1234");
    drop(core);
    let core = Core::open(dir.path().into()).unwrap();
    assert_eq!(fs::read(&first).unwrap(), b"unrelated");
    fs::remove_file(&first).unwrap();
    fs::create_dir(&first).unwrap();
    recover(&core).unwrap();
    fs::remove_dir(&first).unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(dir.path().join("absent"), &first).unwrap();
        recover(&core).unwrap();
        assert!(Path::new(&first).is_symlink());
        fs::remove_file(&first).unwrap();
    }
    recover(&core).unwrap();
    assert_eq!(fs::read(&first).unwrap(), b"1234");
}
