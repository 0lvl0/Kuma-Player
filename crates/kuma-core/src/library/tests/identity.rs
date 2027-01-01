use super::*;

async fn annotate(core: &Arc<Core>, id: &Value) {
    let files = invoke(core, "library:workFiles", id.clone()).await;
    let track = files["mediaFiles"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["type"] == "audio")
        .unwrap();
    invoke(
        core,
        "playback:saveState",
        json!({"filePath":track["path"],"positionMs":5000,"durationMs":10000}),
    )
    .await;
    invoke(
        core,
        "library:updateWork",
        json!({"stableId":id,"title":"自编标题","creator":"作者","tags":["舒缓"]}),
    )
    .await;
    invoke(core, "favorite:set", json!({"id":id,"liked":true})).await;
    let list = invoke(core, "collection:create", json!({"name":"在听"})).await;
    invoke(
        core,
        "collection:addWork",
        json!({"collectionId":list["id"],"workId":id}),
    )
    .await;
}

async fn retained(core: &Arc<Core>, card: &Value, id: &Value) {
    assert_eq!(card["id"], *id);
    assert_eq!(card["title"], "自编标题");
    assert_eq!(card["creator"], "作者");
    assert_eq!(card["metadataJson"]["genres"], json!(["舒缓"]));
    assert_eq!(card["progress"], 0.5);
    assert_eq!(
        invoke(core, "favorite:list", Value::Null).await[0]["id"],
        *id
    );
    assert_eq!(
        invoke(core, "collection:list", Value::Null).await[0]["workIds"],
        json!([id])
    );
}

#[tokio::test]
async fn directory_and_track_renames_keep_edits_history_and_artwork_across_restarts() {
    let (tmp, core, path) = fixture();
    let album = path.join("Album");
    fs::create_dir(&album).unwrap();
    fs::write(album.join("voice.wav"), b"audio").unwrap();
    fs::write(album.join("cover.jpg"), b"image").unwrap();
    let id = scan(&core, &path, 1).await["works"][0]["id"].clone();
    annotate(&core, &id).await;
    drop(core);
    let core = Core::open(tmp.path().join("state")).unwrap();
    // Stage through a third name on case-insensitive volumes too.
    fs::rename(&album, path.join("staging")).unwrap();
    let next = path.join("ALBUM");
    fs::rename(path.join("staging"), &next).unwrap();
    let result = scan(&core, &path, 1).await;
    retained(&core, &result["works"][0], &id).await;
    let cover: String = core
        .db
        .lock()
        .unwrap()
        .query_row("SELECT cover_path FROM works", [], |r| r.get(0))
        .unwrap();
    assert_eq!(
        Path::new(&cover),
        scan::canonical(&next.join("cover.jpg")).unwrap()
    );
    fs::rename(next.join("voice.wav"), next.join("temp")).unwrap();
    fs::rename(next.join("temp"), next.join("Voice.wav")).unwrap();
    let result = scan(&core, &path, 1).await;
    retained(&core, &result["works"][0], &id).await;
    assert_eq!(result["works"][0]["lastPlayedRelativePath"], "Voice.wav");
    let renamed = path.join("新名字");
    fs::rename(next, &renamed).unwrap();
    let result = scan(&core, &path, 1).await;
    retained(&core, &result["works"][0], &id).await;
    // Reusing the old name cannot take the renamed item's original stable ID.
    fs::create_dir(&album).unwrap();
    fs::write(album.join("voice.wav"), b"other").unwrap();
    for _ in 0..2 {
        let result = scan(&core, &path, 1).await;
        let cards = result["works"].as_array().unwrap();
        assert_eq!(cards.len(), 2);
        retained(&core, cards.iter().find(|v| v["id"] == id).unwrap(), &id).await;
        let new = cards.iter().find(|v| v["id"] != id).unwrap();
        assert_eq!(new["title"], "Album");
        assert_eq!(new["progress"], 0.0);
    }
}

#[tokio::test]
async fn replacement_mount_is_rejected_even_when_empty_and_the_original_recovers() {
    let (tmp, core, path) = fixture();
    core.start_media().await.unwrap();
    fs::write(path.join("song.wav"), b"audio").unwrap();
    let first = scan(&core, &path, 1).await;
    let id = &first["works"][0]["id"];
    annotate(&core, id).await;
    let details = invoke(&core, "library:workFiles", id.clone()).await;
    let original = details["mediaFiles"][0]["url"].as_str().unwrap();
    let filename = details["mediaFiles"][0]["path"].as_str().unwrap();
    let local = core.local_url(Path::new(filename));
    assert_eq!(core.durable_url(original).as_deref(), Some(filename));
    let prior = tmp.path().join("original");
    fs::rename(&path, &prior).unwrap();
    fs::create_dir(&path).unwrap();
    for empty in [true, false] {
        if !empty {
            fs::write(path.join("song.wav"), b"other").unwrap();
        }
        let rejected = invoke(&core, "library:reconnectRoot", json!({"rootId":1})).await;
        assert_eq!(rejected["connected"], false);
        assert_eq!(rejected["root"]["status"], "unreachable");
        assert!(!owns_file(&core.db.lock().unwrap(), filename));
        assert!(core.durable_url(original).is_none());
        assert!(dispatch(&core, "library:workFiles", id.clone())
            .await
            .unwrap_err()
            .contains("接回原来源"));
        for url in [original, &local] {
            assert_eq!(core.http.get(url).send().await.unwrap().status(), 403);
        }
        let err = dispatch(&core, "library:scan", json!({"rootPath":first["rootPath"]}))
            .await
            .unwrap_err();
        assert!(
            err.contains("保留原索引") && err.contains("接回原来源"),
            "{err}"
        );
        let cards = invoke(&core, "library:listWorks", Value::Null).await;
        retained(&core, &cards[0], id).await;
    }
    fs::rename(&path, tmp.path().join("replacement")).unwrap();
    fs::rename(&prior, &path).unwrap();
    assert_eq!(
        invoke(&core, "library:reconnectRoot", json!({"rootId":1})).await["connected"],
        true
    );
    assert!(owns_file(&core.db.lock().unwrap(), filename));
    assert_eq!(core.durable_url(original).as_deref(), Some(filename));
    assert_eq!(
        core.http
            .get(original)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
            .as_ref(),
        b"audio"
    );
    let result = scan(&core, &path, 1).await;
    retained(&core, &result["works"][0], id).await;
    // In-place re-encoding (a fresh file on the original disk) is still valid.
    fs::rename(path.join("song.wav"), tmp.path().join("old.wav")).unwrap();
    fs::write(path.join("song.wav"), b"re-encoded").unwrap();
    let result = scan(&core, &path, 1).await;
    retained(&core, &result["works"][0], id).await;
    invoke(&core, "library:clearRootIndex", json!({"rootId":1})).await;
    fs::rename(&path, &prior).unwrap();
    fs::rename(tmp.path().join("replacement"), &path).unwrap();
    let result = scan(&core, &path, 1).await;
    assert_ne!(result["works"][0]["id"], *id);
    assert_eq!(result["works"][0]["title"], "song");
    assert_eq!(result["works"][0]["progress"], 0.0);
}

#[tokio::test]
async fn upgrading_a_catalog_does_not_adopt_an_empty_mount() {
    let (tmp, core, path) = fixture();
    fs::write(path.join("song.wav"), b"legacy").unwrap();
    let id = scan(&core, &path, 1).await["works"][0]["id"].clone();
    annotate(&core, &id).await;
    {
        let db = core.db.lock().unwrap();
        db.execute_batch("DROP TABLE local_work_identity; DROP TABLE local_root_identity;")
            .unwrap();
        init(&db).unwrap();
    }
    let original = tmp.path().join("original");
    fs::rename(&path, &original).unwrap();
    fs::create_dir(&path).unwrap();
    assert_eq!(
        invoke(&core, "library:reconnectRoot", json!({"rootId":1})).await["connected"],
        false
    );
    fs::remove_dir(&path).unwrap();
    fs::rename(&original, &path).unwrap();
    let result = scan(&core, &path, 1).await;
    retained(&core, &result["works"][0], &id).await;
    fs::rename(path.join("song.wav"), path.join("renamed.wav")).unwrap();
    let result = scan(&core, &path, 1).await;
    retained(&core, &result["works"][0], &id).await;
}

#[tokio::test]
async fn hard_links_and_other_roots_do_not_steal_an_edited_work() {
    let (tmp, core, path) = fixture();
    let other = tmp.path().join("other");
    fs::create_dir(&other).unwrap();
    fs::write(path.join("one.wav"), b"audio").unwrap();
    fs::hard_link(path.join("one.wav"), path.join("two.wav")).unwrap();
    let first = scan(&core, &path, 1).await;
    let id = &first["works"][0]["id"];
    annotate(&core, id).await;
    fs::rename(path.join("two.wav"), path.join("other.wav")).unwrap();
    let result = scan(&core, &path, 1).await;
    retained(&core, &result["works"][0], id).await;
    assert_eq!(result["works"][1]["progress"], 0.0);
    fs::remove_file(path.join("other.wav")).unwrap();
    scan(&core, &path, 1).await;
    fs::rename(path.join("one.wav"), other.join("one.wav")).unwrap();
    let second = scan(&core, &other, 1).await;
    assert_ne!(second["works"][0]["id"], *id);
    assert_eq!(second["works"][0]["progress"], 0.0);
    assert_eq!(second["works"][0]["title"], "one");
}

#[tokio::test]
async fn earlier_replacement_name_cannot_steal_a_renamed_track_in_one_scan_or_after_clear() {
    let (_tmp, core, path) = fixture();
    fs::write(path.join("A.wav"), b"original").unwrap();
    let id = scan(&core, &path, 1).await["works"][0]["id"].clone();
    annotate(&core, &id).await;
    fs::rename(path.join("A.wav"), path.join("Z.wav")).unwrap();
    fs::write(path.join("A.wav"), b"replacement").unwrap();
    for cleared in [false, true] {
        if cleared {
            invoke(&core, "library:clearRootIndex", json!({"rootId":1})).await;
        }
        let result = scan(&core, &path, 1).await;
        let cards = result["works"].as_array().unwrap();
        assert_eq!(cards.len(), 2);
        let original = cards.iter().find(|v| v["id"] == id).unwrap();
        assert_eq!(original["lastPlayedRelativePath"], "Z.wav");
        assert_eq!(original["progress"], 0.5);
        if !cleared {
            retained(&core, original, &id).await;
        }
        let new = cards.iter().find(|v| v["id"] != id).unwrap();
        assert_eq!(new["title"], "A");
        assert_eq!(new["progress"], 0.0);
    }
}

#[tokio::test]
async fn parent_and_nested_roots_can_apply_the_same_rename() {
    let (_tmp, core, path) = fixture();
    let child = path.join("Album");
    fs::create_dir(&child).unwrap();
    fs::write(child.join("one.wav"), b"same").unwrap();
    let id = scan(&core, &path, 1).await["works"][0]["id"].clone();
    scan(&core, &child, 0).await;
    annotate(&core, &id).await;
    fs::rename(child.join("one.wav"), child.join("two.wav")).unwrap();
    for (dir, depth) in [(&path, 1), (&child, 0)] {
        let result = scan(&core, dir, depth).await;
        assert_eq!(result["works"][0]["lastPlayedRelativePath"], "two.wav");
        assert_eq!(result["works"][0]["progress"], 0.5);
    }
}

#[tokio::test]
async fn unverified_legacy_mount_stays_isolated_after_explicit_index_removal() {
    let (tmp, core, path) = fixture();
    fs::write(path.join("song.wav"), b"legacy").unwrap();
    let id = scan(&core, &path, 1).await["works"][0]["id"].clone();
    annotate(&core, &id).await;
    {
        let db = core.db.lock().unwrap();
        db.execute_batch("DELETE FROM local_root_identity; DELETE FROM local_work_identity;")
            .unwrap();
    }
    fs::rename(&path, tmp.path().join("old")).unwrap();
    fs::create_dir(&path).unwrap();
    fs::write(path.join("song.wav"), b"replacement").unwrap();
    assert_eq!(
        invoke(&core, "library:reconnectRoot", json!({"rootId":1})).await["connected"],
        false
    );
    invoke(&core, "library:clearRootIndex", json!({"rootId":1})).await;
    let result = scan(&core, &path, 1).await;
    assert_ne!(result["works"][0]["id"], id);
    assert_eq!(result["works"][0]["progress"], 0.0);
}

#[tokio::test]
async fn private_import_legacy_migration_survives_restored_creation_dates() {
    let (_tmp, core, _) = fixture();
    let album = core
        .data_dir
        .join("imports/0123456789abcdef0123456789abcdef/作品");
    fs::create_dir_all(&album).unwrap();
    fs::write(album.join("song.wav"), b"audio").unwrap();
    let id = scan(&core, &album, 0).await["works"][0]["id"].clone();
    annotate(&core, &id).await;
    {
        let db = core.db.lock().unwrap();
        db.execute_batch(
            "DELETE FROM local_root_identity; DELETE FROM local_work_identity;
            UPDATE library_roots SET last_scanned_at='2020-01-01T00:00:00.000Z';",
        )
        .unwrap();
    }
    let result = scan(&core, &album, 0).await;
    retained(&core, &result["works"][0], &id).await;
}

#[tokio::test]
async fn an_orphan_position_at_the_destination_never_overrides_the_moved_file() {
    let (_tmp, core, path) = fixture();
    fs::write(path.join("A.wav"), b"one").unwrap();
    fs::write(path.join("B.wav"), b"two").unwrap();
    let id = scan(&core, &path, 0).await["works"][0]["id"].clone();
    let files = invoke(&core, "library:workFiles", id.clone()).await;
    for (i, position) in [4000, 9000].into_iter().enumerate() {
        invoke(
            &core,
            "playback:saveState",
            json!({"filePath":files["mediaFiles"][i]["path"],
            "positionMs":position,"durationMs":10000}),
        )
        .await;
    }
    core.db
        .lock()
        .unwrap()
        .execute(
            "UPDATE playback_positions SET updated_at='2099' WHERE file_path=?",
            [files["mediaFiles"][1]["path"].as_str().unwrap()],
        )
        .unwrap();
    fs::remove_file(path.join("B.wav")).unwrap();
    scan(&core, &path, 0).await;
    fs::rename(path.join("A.wav"), path.join("B.wav")).unwrap();
    let result = scan(&core, &path, 0).await;
    assert_eq!(result["works"][0]["progress"], 0.4);
    assert_eq!(result["works"][0]["lastPlayedRelativePath"], "B.wav");
}
