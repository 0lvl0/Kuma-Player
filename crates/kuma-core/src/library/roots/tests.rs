use super::*;

#[test]
fn changing_a_route_cannot_take_over_another_saved_library() {
    let tmp = tempfile::tempdir().unwrap();
    let core = Core::open(tmp.path().into()).unwrap();
    let db = core.db.lock().unwrap();
    let first = "http://127.0.0.1:19881";
    let second = "http://127.0.0.1:19882";
    let saved = upsert_remote(&db, first, "NAS A", false).unwrap();
    let id = saved["id"].as_u64().unwrap();
    let stable = format!("kikoeru:root-{id}:42");
    let audio = format!("{first}/audio");
    playback::request(
        &core,
        &db,
        "playback:rememberWork",
        &json!({"rootId":id,"work":{
            "id":stable,"sourceType":"kikoeru","language":"ja","workKind":"folder",
            "progress":0,"metadataJson":{"provider":"kikoeru"},"subtitleFiles":[],
            "mediaFiles":[{"type":"audio","path":audio,"url":audio,"relativePath":"a.mp3"}]
        }}),
    )
    .unwrap();
    let current = upsert_remote(&db, second, "NAS B", false).unwrap();
    let active = current["id"].as_u64().unwrap();
    let before = remote_roots(&db).unwrap();
    assert_eq!(before.len(), 2);
    assert!(update_remote(&db, active, first).is_err());
    assert_eq!(remote_roots(&db).unwrap(), before);
    let restored = upsert_remote(&db, first, "NAS A", false).unwrap();
    assert_eq!(restored["id"], id);
    assert_eq!(
        files::detail(&core, &db, &stable).unwrap()["mediaFiles"][0]["path"],
        audio
    );

    // An explicitly cleared, empty root may be reclaimed on a route change.
    clear(&core, &db, active).unwrap();
    assert_eq!(remote_roots(&db).unwrap(), vec![restored]);
    assert_eq!(update_remote(&db, id, second).unwrap()["id"], id);
    assert!(by_id(&db, active).is_err());
}

#[tokio::test]
async fn remount_moves_the_cached_manifest_and_keeps_the_newest_position_per_track() {
    let tmp = tempfile::tempdir().unwrap();
    let core = Core::open(tmp.path().join("state")).unwrap();
    let share = tmp.path().join("共享");
    let album = share.join("album");
    std::fs::create_dir_all(&album).unwrap();
    for name in ["a.mp3", "b.mp3", "a.lrc", "cover.jpg"] {
        std::fs::write(album.join(name), b"fixture").unwrap();
    }
    allow_scan(&core, &share).unwrap();
    let scan = dispatch(
        &core,
        "library:scan",
        json!({"rootPath":share,"workDirectoryDepth":1}),
    )
    .await
    .unwrap();
    let stable = scan["works"][0]["id"].as_str().unwrap();
    let old = scan["rootPath"].as_str().unwrap();
    let mount = Path::new(old).with_file_name("共享 1");
    let next = mount.to_str().unwrap();
    let db = core.db.lock().unwrap();
    let id = list(&db, Some("local")).unwrap()[0]["id"].as_u64().unwrap();
    let track = |base: &str, name: &str| Path::new(base).join("album").join(name);
    for (base, name, pos, date) in [
        (old, "a.mp3", 4000, "2026-07-20"),
        (next, "a.mp3", 1000, "2026-07-22"),
        (old, "b.mp3", 2000, "2026-07-21"),
        (next, "b.mp3", 3000, "2026-07-20"),
    ] {
        db.execute(
            "INSERT INTO playback_positions(file_path,position_ms,duration_ms,updated_at)
             VALUES (?,?,5000,?)",
            params![track(base, name).to_str().unwrap(), pos, date],
        )
        .unwrap();
    }
    let row = db
        .query_row("SELECT id FROM works WHERE stable_id=?", [stable], |r| {
            r.get::<_, u64>(0)
        })
        .unwrap();
    playback::progress(&db, row).unwrap();
    let before = files::single(&core, &db, row).unwrap();
    assert_eq!(before["progress"], 0.6);
    assert_eq!(before["lastPlayedRelativePath"], "b.mp3");
    let tx = db.unchecked_transaction().unwrap();
    rebind(&tx, id, old, next, false).unwrap();
    tx.commit().unwrap();

    assert_eq!(by_id(&db, id).unwrap()["path"], next);
    let after = files::single(&core, &db, row).unwrap();
    assert_eq!(after["progress"], 0.3);
    assert_eq!(after["lastPlayedRelativePath"], "a.mp3");
    let (base, cover): (String, String) = db
        .query_row(
            "SELECT work_path,cover_path FROM works WHERE stable_id=?",
            [stable],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(Path::new(&base), mount.join("album"));
    assert_eq!(Path::new(&cover), track(next, "cover.jpg"));
    let manifest = files::detail(&core, &db, stable).unwrap();
    assert_eq!(
        manifest["subtitleFiles"][0]["path"],
        json!(track(next, "a.lrc"))
    );
    for (name, pos) in [("a.mp3", 1000), ("b.mp3", 2000)] {
        let path = json!(track(next, name));
        assert!(manifest["mediaFiles"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["path"] == path));
        assert_eq!(
            playback::native_position(&core, &db, &path),
            Some((pos, Some(5000)))
        );
        assert_eq!(
            playback::native_position(&core, &db, &json!(track(old, name))),
            None
        );
    }
}

#[tokio::test]
async fn remount_refreshes_a_nested_roots_card_only_for_the_same_track() {
    use std::fs;
    for depth in [0, 1] {
        let tmp = tempfile::tempdir().unwrap();
        let core = Core::open(tmp.path().join("state")).unwrap();
        let base = scan::canonical(tmp.path()).unwrap();
        let old = base.join("original");
        let next = base.join("current");
        let child = next.join("album");
        let sibling = base.join("other").join("album");
        let scan = |path: &Path, depth: u8| {
            allow_scan(&core, path).unwrap();
            dispatch(
                &core,
                "library:scan",
                json!({"rootPath":path,"workDirectoryDepth":depth}),
            )
        };
        let save = |track: &Path, position: u64| {
            dispatch(
                &core,
                "playback:saveState",
                json!({"filePath":track,"positionMs":position,"durationMs":10000}),
            )
        };
        for folder in [&child, &sibling] {
            fs::create_dir_all(folder).unwrap();
            fs::write(folder.join("track.wav"), b"audio").unwrap();
        }
        let nested = scan(&child, 0).await.unwrap()["works"][0]["id"].clone();
        let other = scan(&sibling, 0).await.unwrap()["works"][0]["id"].clone();
        assert_eq!(
            save(&child.join("track.wav"), 1000).await.unwrap()["ok"],
            true
        );
        assert_eq!(
            save(&sibling.join("track.wav"), 2000).await.unwrap()["ok"],
            true
        );

        fs::rename(&next, &old).unwrap();
        let parent = scan(&old, depth).await.unwrap()["works"][0]["id"].clone();
        assert_eq!(
            save(&old.join("album").join("track.wav"), 9000)
                .await
                .unwrap()["ok"],
            true
        );
        fs::rename(&old, &next).unwrap();
        {
            let db = core.db.lock().unwrap();
            let id = db
                .query_row(
                    "SELECT id FROM library_roots WHERE path=?",
                    [old.to_str()],
                    |r| r.get(0),
                )
                .unwrap();
            let tx = db.unchecked_transaction().unwrap();
            rebind(
                &tx,
                id,
                old.to_str().unwrap(),
                next.to_str().unwrap(),
                false,
            )
            .unwrap();
            tx.commit().unwrap();
        }
        let saved = dispatch(&core, "playback:getState", json!(child.join("track.wav")))
            .await
            .unwrap();
        assert_eq!(saved["positionMs"], 9000);
        let cards = dispatch(&core, "library:listWorks", Value::Null)
            .await
            .unwrap();
        let progress = |id: &Value| {
            cards
                .as_array()
                .unwrap()
                .iter()
                .find(|card| &card["id"] == id)
                .unwrap()["progress"]
                .clone()
        };
        assert_eq!(progress(&parent), 0.9);
        assert_eq!(progress(&other), 0.2);
        assert_eq!(progress(&nested), 0.9);
        assert_eq!(scan(&child, 0).await.unwrap()["works"][0]["progress"], 0.9);
    }
}
