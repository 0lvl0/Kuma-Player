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
        (next, "a.mp3", 1000, "2026-07-21"),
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
    let tx = db.unchecked_transaction().unwrap();
    rebind(&tx, id, old, next, false).unwrap();
    tx.commit().unwrap();

    assert_eq!(by_id(&db, id).unwrap()["path"], next);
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
