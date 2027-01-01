use super::*;

async fn saved(core: &Arc<Core>, work: &Value, head_only: bool) -> Value {
    core.dispatch(
        "playback:queueHistory",
        json!({"op":"read","workId":work,"headOnly":head_only}),
    )
    .await
    .unwrap()["saved"]
        .take()
}

async fn save(core: &Arc<Core>, work: &Value, track: &str, order: Value) {
    assert_eq!(core.dispatch(
       "playback:queueHistory",
       json!({"op":"save","workId":work,"scope":"","track":track,"repeatMode":"all","order":order}),
    ).await.unwrap(), true);
}

#[tokio::test]
async fn directory_move_reports_the_confirmed_path_only_in_the_scan_event() {
    let (_tmp, core, path) = fixture();
    let events = Arc::new(Mutex::new(Vec::new()));
    let captured = events.clone();
    core.events(move |channel, data| {
        if channel == "library:workFound" {
            captured.lock().unwrap().push(data);
        }
    });
    let old = path.join("A");
    let new = path.join("B");
    fs::create_dir(&old).unwrap();
    fs::write(old.join("a.wav"), b"sample").unwrap();
    let id = scan(&core, &path, 1).await["works"][0]["id"].clone();
    let key = "0:audio:a.wav";
    save(&core, &id, key, json!({"manual":[key]})).await;
    core.store.lock().unwrap().execute_batch(
        "CREATE TEMP TRIGGER no_head_write BEFORE UPDATE ON queue_heads BEGIN SELECT RAISE(ABORT,'unexpected'); END;
         CREATE TEMP TRIGGER no_order_write BEFORE UPDATE ON queue_orders BEGIN SELECT RAISE(ABORT,'unexpected'); END;"
    ).unwrap();
    fs::rename(&old, &new).unwrap();
    let result = scan(&core, &path, 1).await;
    assert!(result["works"][0].get("localTrackRenames").is_none());
    scan(&core, &path, 1).await;
    assert_eq!(saved(&core, &id, false).await["manual"], json!([key]));
    let events = events.lock().unwrap();
    assert_eq!(events.len(), 3);
    assert!(events[0].get("localTrackRenames").is_none());
    assert_eq!(events[1]["id"], id);
    assert_eq!(
        events[1]["localTrackRenames"][key],
        json!([key, scan::canonical(&new.join("a.wav")).unwrap()])
    );
    assert!(events[2].get("localTrackRenames").is_none());
}

#[tokio::test]
async fn renamed_track_keeps_history_when_another_file_takes_its_old_name() {
    let (tmp, core, path) = fixture();
    let album = path.join("作品");
    fs::create_dir(&album).unwrap();
    let old = album.join("声_音%.wav");
    let next = album.join("改名.wav");
    fs::write(&old, b"original").unwrap();
    fs::write(album.join("甲.mp3"), b"other").unwrap();
    let id = scan(&core, &path, 1).await["works"][0]["id"].clone();
    invoke(
        &core,
        "playback:saveState",
        json!({
            "filePath":scan::canonical(&old).unwrap(), "positionMs":600, "durationMs":1000,
        }),
    )
    .await;
    let key = "0:audio:声_音%.wav";
    let fresh = "0:audio:改名.wav";
    let first = "0:audio:甲.mp3";
    let unknown = "0:audio:缺失.mp3";
    // A stale destination key already has an explicit slot. Do not create a second one.
    save(&core, &id, key, json!({
        "manual":[key,first,fresh,unknown,"1:audio:声_音%.wav","0:video:声_音%.wav"],"shuffled":[key,first],
    })).await;
    fs::rename(&old, &next).unwrap();
    scan(&core, &path, 1).await;
    fs::write(&old, b"unrelated").unwrap();
    scan(&core, &path, 1).await;
    drop(core);
    let core = Core::open(tmp.path().join("state")).unwrap();
    assert_eq!(
        saved(&core, &id, true).await,
        json!({"track":fresh,"repeatMode":"all"})
    );
    assert_eq!(
        saved(&core, &id, false).await,
        json!({
            "track":fresh,"repeatMode":"all","manual":[first,fresh,unknown,"1:audio:声_音%.wav","0:video:声_音%.wav"],"shuffled":[fresh,first],
        })
    );
    assert_eq!(
        invoke(
            &core,
            "playback:getState",
            json!(scan::canonical(&next).unwrap())
        )
        .await["positionMs"],
        600
    );
    assert!(invoke(
        &core,
        "playback:getState",
        json!(scan::canonical(&old).unwrap())
    )
    .await
    .is_null());
    // Once the scan has completed, an explicit selection of the new file wins.
    save(&core, &id, key, json!({"manual":[key,first]})).await;
    scan(&core, &path, 1).await;
    assert_eq!(
        saved(&core, &id, false).await,
        json!({"track":key,"repeatMode":"all","manual":[key,first]})
    );
}

#[tokio::test]
async fn unrelated_cursor_without_checkpoint_is_preserved_for_each_nested_root() {
    let (_tmp, core, path) = fixture();
    let album = path.join("album");
    fs::create_dir(&album).unwrap();
    for name in ["a.wav", "b.wav", "v.mp4"] {
        fs::write(album.join(name), b"sample").unwrap();
    }
    let outer = scan(&core, &path, 1).await["works"][0]["id"].clone();
    let inner = scan(&core, &album, 0).await["works"][0]["id"].clone();
    assert_ne!(inner, outer);
    let order = json!({"manual":["0:audio:b.wav","0:video:v.mp4","0:audio:a.wav"]});
    for id in [&outer, &inner] {
        save(&core, id, "0:audio:b.wav", order.clone()).await;
    }
    fs::rename(album.join("a.wav"), album.join("c.wav")).unwrap();
    fs::rename(album.join("v.mp4"), album.join("m.mp4")).unwrap();
    scan(&core, &path, 1).await;
    let expected = json!({"track":"0:audio:b.wav","repeatMode":"all","manual":["0:audio:b.wav","0:video:m.mp4","0:audio:c.wav"]});
    assert_eq!(saved(&core, &outer, false).await, expected);
    assert_eq!(saved(&core, &inner, false).await["manual"], order["manual"]);
    scan(&core, &album, 0).await;
    assert_eq!(saved(&core, &inner, false).await, expected);
}

#[tokio::test]
async fn unknown_identity_or_changed_media_type_is_not_a_queue_rename() {
    let (tmp, core, path) = fixture();
    let album = path.join("album");
    fs::create_dir(&album).unwrap();
    for name in ["a.wav", "b.wav", "c.wav"] {
        fs::write(album.join(name), b"same").unwrap();
    }
    fs::hard_link(album.join("a.wav"), tmp.path().join("hardlink.wav")).unwrap();
    let id = scan(&core, &path, 1).await["works"][0]["id"].clone();
    let order = json!({"manual":["0:audio:a.wav","0:audio:b.wav","0:audio:c.wav"]});
    save(&core, &id, "0:audio:a.wav", order.clone()).await;
    fs::rename(album.join("a.wav"), album.join("d.wav")).unwrap();
    fs::rename(album.join("b.wav"), album.join("b.mp4")).unwrap();
    fs::rename(album.join("c.wav"), tmp.path().join("retired.wav")).unwrap();
    fs::write(album.join("renamed.wav"), b"same").unwrap();
    scan(&core, &path, 1).await;
    let read = saved(&core, &id, false).await;
    assert_eq!(read["track"], "0:audio:a.wav");
    assert_eq!(read["manual"], order["manual"]);
}

#[tokio::test]
async fn corrupt_order_is_left_intact_without_blocking_rename_or_another_scope() {
    let (_tmp, core, path) = fixture();
    fs::write(path.join("a.wav"), b"sample").unwrap();
    let id = scan(&core, &path, 1).await["works"][0]["id"].clone();
    save(
        &core,
        &id,
        "0:audio:a.wav",
        json!({"manual":["0:audio:a.wav"]}),
    )
    .await;
    {
        let db = core.store.lock().unwrap();
        db.execute("UPDATE queue_orders SET shuffled='[bad'", [])
            .unwrap();
        db.execute(
            "INSERT INTO queue_heads SELECT 'other',work,track,repeat_mode FROM queue_heads",
            [],
        )
        .unwrap();
    }
    fs::rename(path.join("a.wav"), path.join("new.wav")).unwrap();
    scan(&core, &path, 1).await;
    assert_eq!(saved(&core, &id, true).await["track"], "0:audio:new.wav");
    let db = core.store.lock().unwrap();
    let (manual, shuffled) = db
        .query_row("SELECT manual,shuffled FROM queue_orders", [], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .unwrap();
    assert_eq!(manual, r#"["0:audio:new.wav"]"#);
    assert_eq!(shuffled, "[bad");
    assert_eq!(
        db.query_row(
            "SELECT track FROM queue_heads WHERE scope='other'",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "0:audio:a.wav"
    );
}

async fn interrupted_rename(fail_catalog: bool) -> (TempDir, Arc<Core>, PathBuf, Value) {
    let (tmp, core, path) = fixture();
    let album = path.join("album");
    fs::create_dir(&album).unwrap();
    for name in ["a.wav", "b.wav"] {
        fs::write(album.join(name), b"sample").unwrap();
    }
    let id = scan(&core, &path, 1).await["works"][0]["id"].clone();
    let a = "0:audio:a.wav";
    let b = "0:audio:b.wav";
    save(&core, &id, a, json!({"manual":[b,a],"shuffled":[a,b]})).await;
    fs::rename(album.join("a.wav"), album.join("c.wav")).unwrap();
    fs::write(album.join("a.wav"), b"replacement").unwrap();

    // Let both UPDATEs succeed. Only the selected COMMIT will fail.
    let (connection, table) = if fail_catalog {
        (&core.db, "local_work_identity")
    } else {
        (&core.store, "queue_orders")
    };
    connection
        .lock()
        .unwrap()
        .execute_batch(&format!(
            "CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY);
         CREATE TEMP TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
         CREATE TEMP TRIGGER fail_commit AFTER UPDATE ON {table}
         BEGIN INSERT INTO child VALUES(1); END;"
        ))
        .unwrap();
    let moves = Arc::new(Mutex::new(Vec::new()));
    let captured = moves.clone();
    core.events(move |channel, data| {
        if channel == "library:workFound" {
            captured.lock().unwrap().push(data);
        }
    });
    allow_scan(&core, &path).unwrap();
    let request = json!({"rootPath":path, "workDirectoryDepth":1});
    let error = dispatch(&core, "library:scan", request).await.unwrap_err();
    assert!(error.contains("FOREIGN KEY"), "{error}");
    // The live player needs a committed catalog move even if the separate
    // queue write is deferred. A rolled-back catalog must never announce it.
    {
        let events = moves.lock().unwrap();
        if fail_catalog {
            assert!(events.is_empty());
        } else {
            assert_eq!(events.len(), 1);
            assert_eq!(events[0]["id"], id);
            assert_eq!(events[0]["localTrackRenames"][a][0], "0:audio:c.wav");
        }
    }
    connection
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER fail_commit")
        .unwrap();
    assert_eq!(saved(&core, &id, true).await["track"], a);
    (tmp, core, path, id)
}

#[tokio::test]
async fn recover_a_queue_only_if_the_catalog_committed_the_move() {
    for (fail_catalog, reopen) in [(false, true), (false, false), (true, true)] {
        let (tmp, core, path, id) = interrupted_rename(fail_catalog).await;
        let core = if reopen {
            drop(core);
            Core::open(tmp.path().join("state")).unwrap()
        } else {
            scan(&core, &path, 1).await;
            core
        };
        if fail_catalog {
            assert_eq!(saved(&core, &id, true).await["track"], "0:audio:a.wav");
        }
        let c = "0:audio:c.wav";
        let b = "0:audio:b.wav";
        let expected = json!({"track":c,"repeatMode":"all","manual":[b,c],"shuffled":[c,b]});
        if !fail_catalog {
            assert_eq!(saved(&core, &id, false).await, expected);
        }
        scan(&core, &path, 1).await;
        assert_eq!(saved(&core, &id, false).await, expected);
    }
}

#[tokio::test]
async fn interrupted_rename_never_overwrites_a_new_selection_or_layout() {
    for track in [Some("0:audio:b.wav"), Some("0:audio:a.wav"), None] {
        let (tmp, core, path, id) = interrupted_rename(false).await;
        if let Some(track) = track {
            // A replacement is a new choice even if its key has not changed.
            save(&core, &id, track, Value::Null).await;
        } else {
            core.store
                .lock()
                .unwrap()
                .execute("UPDATE queue_orders SET shuffled=NULL", [])
                .unwrap();
        }
        let expected = saved(&core, &id, false).await;
        drop(core);
        let core = Core::open(tmp.path().join("state")).unwrap();
        scan(&core, &path, 1).await;
        assert_eq!(saved(&core, &id, false).await, expected);
    }
}

#[tokio::test]
async fn ignored_legacy_import_leaves_the_pending_move_untouched() {
    let (tmp, core, _path, id) = interrupted_rename(false).await;
    let changes = || core.store.lock().unwrap().total_changes();
    let before = changes();
    let legacy = json!({
        "op":"save","workId":id,"scope":"","track":"0:audio:b.wav",
        "repeatMode":"off","order":{},"import":true
    });
    assert_eq!(
        core.dispatch("playback:queueHistory", legacy)
            .await
            .unwrap(),
        false
    );
    assert_eq!(changes(), before);
    drop(core);
    let core = Core::open(tmp.path().join("state")).unwrap();
    assert_eq!(saved(&core, &id, true).await["track"], "0:audio:c.wav");
}

#[tokio::test]
async fn bad_repair_rows_preserve_the_cursor_and_do_not_block_other_works() {
    let (tmp, core, _path, id) = interrupted_rename(false).await;
    core.store.lock().unwrap().execute_batch(
        "INSERT INTO queue_heads VALUES('','1','0:audio:one.wav','one'),('','2','0:audio:two.wav','one');
         INSERT INTO queue_renames(work,root,expected,mapping)
         VALUES('1',3,'wrong type','{}'),('2',4,zeroblob(32),x'00');"
    ).unwrap();
    drop(core);
    let core = Core::open(tmp.path().join("state")).unwrap();
    assert_eq!(saved(&core, &id, true).await["track"], "0:audio:c.wav");
    assert_eq!(
        saved(&core, &json!("1"), true).await["track"],
        "0:audio:one.wav"
    );
    assert_eq!(
        saved(&core, &json!("2"), true).await["track"],
        "0:audio:two.wav"
    );
    let store = core.store.lock().unwrap();
    assert!(!store
        .prepare("SELECT 1 FROM queue_renames")
        .unwrap()
        .exists([])
        .unwrap());
}
