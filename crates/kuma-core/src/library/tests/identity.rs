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
    // A replacement can have both the same length and the same birth time.
    fs::write(path.join("A.wav"), b"new data").unwrap();
    #[cfg(windows)]
    set_creation_time(
        &path.join("A.wav"),
        fs::metadata(path.join("Z.wav")).unwrap().created().unwrap(),
    );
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

fn alias_sample(root: &Path, name: &str, suffix: &str) -> PathBuf {
    let path = root.join(format!("{name}{suffix}"));
    if suffix.is_empty() {
        fs::create_dir(&path).unwrap();
        fs::write(path.join("track.wav"), b"sample").unwrap();
    } else {
        fs::write(&path, b"sample").unwrap();
    }
    path
}

#[tokio::test]
async fn a_confirmed_move_can_take_a_vacated_name_without_giving_away_its_favorites() {
    for (suffix, renamed) in [("", true), (".wav", true), ("", false)] {
        let (tmp, core, root) = fixture();
        let first = alias_sample(&root, "A", suffix);
        let second = alias_sample(&root, "B", suffix);
        let track = if suffix.is_empty() {
            fs::rename(second.join("track.wav"), second.join("other.wav")).unwrap();
            first.join("track.wav")
        } else {
            first.clone()
        };
        let target = if renamed {
            root.join(format!("Z{suffix}"))
        } else {
            first.clone()
        };
        let result = scan(&core, &root, 1).await;
        let old = &result["works"][0]["id"];
        let current = &result["works"][1]["id"];
        let path = scan::canonical(&track).unwrap();
        invoke(
            &core,
            "playback:saveState",
            json!({"filePath":path,"positionMs":2500,"durationMs":10000}),
        )
        .await;
        invoke(&core, "favorite:set", json!({"id":old,"liked":true})).await;
        annotate(&core, current).await;
        if renamed {
            fs::rename(&first, &target).unwrap();
            scan(&core, &root, 1).await;
        }
        fs::rename(&target, tmp.path().join("away")).unwrap();
        scan(&core, &root, 1).await;

        fs::rename(&second, &target).unwrap();
        let moved = scan(&core, &root, 1).await;
        retained(&core, &moved["works"][0], current).await;
        drop(core);
        let core = Core::open(tmp.path().join("state")).unwrap();
        // A newly added track may have the former occupant's filename.
        if suffix.is_empty() {
            fs::write(target.join("track.wav"), b"new").unwrap();
        }
        // The original name may be reused, but its favorite is still reserved.
        alias_sample(&root, if renamed { "A" } else { "Z" }, suffix);
        let result = scan(&core, &root, 1).await;
        let cards = result["works"].as_array().unwrap();
        assert_eq!(cards.len(), 2);
        retained(
            &core,
            cards.iter().find(|w| w["id"] == *current).unwrap(),
            current,
        )
        .await;
        assert!(cards.iter().all(|w| w["id"] != *old));
        assert_eq!(
            invoke(&core, "favorite:list", Value::Null).await[1]["id"],
            *old
        );
    }
}

#[tokio::test]
async fn a_new_track_at_a_vacated_alias_cannot_use_a_nested_roots_position() {
    let (tmp, core, root) = fixture();
    let first = alias_sample(&root, "A", "");
    let second = alias_sample(&root, "B", "");
    fs::rename(second.join("track.wav"), second.join("other.wav")).unwrap();
    let target = root.join("Z");
    let cards = scan(&core, &root, 1).await;
    annotate(&core, &cards["works"][0]["id"]).await;
    fs::rename(first, &target).unwrap();
    scan(&core, &root, 1).await;
    let nested = scan(&core, &target, 0).await;
    let child = &nested["works"][0]["id"];
    fs::rename(&target, tmp.path().join("away")).unwrap();
    scan(&core, &root, 1).await;
    fs::rename(second, &target).unwrap();
    fs::write(target.join("track.wav"), b"new").unwrap();
    let result = dispatch(&core, "library:scan", json!({"rootPath":cards["rootPath"]})).await;
    assert!(result.unwrap_err().contains("播放记录"));
    fs::rename(target.join("track.wav"), target.join("new.wav")).unwrap();
    let recovered = scan(&core, &root, 1).await;
    assert_eq!(recovered["works"][0]["id"], cards["works"][1]["id"]);
    assert_eq!(recovered["works"][0]["progress"], 0.0);
    let saved = invoke(&core, "library:listWorks", json!({"queueWorkIds":[child]})).await;
    assert_eq!(saved[0]["progress"], 0.5);
    assert_eq!(
        invoke(
            &core,
            "playback:getState",
            saved[0]["mediaFiles"][0]["path"].clone()
        )
        .await["positionMs"],
        5000
    );
}

#[tokio::test]
async fn undoing_a_rename_reclaims_the_original_name_after_a_temporary_replacement() {
    for suffix in ["", ".wav"] {
        let (tmp, core, root) = fixture();
        let original = alias_sample(&root, "A", suffix);
        let moved = root.join(format!("Z{suffix}"));
        let id = scan(&core, &root, 1).await["works"][0]["id"].clone();
        annotate(&core, &id).await;
        fs::rename(&original, &moved).unwrap();
        scan(&core, &root, 1).await;
        alias_sample(&root, "A", suffix);
        let result = scan(&core, &root, 1).await;
        let temporary = result["works"]
            .as_array()
            .unwrap()
            .iter()
            .find(|w| w["id"] != id)
            .unwrap();
        invoke(
            &core,
            "collection:addWork",
            json!({"newName":"临时列表","workId":temporary["id"]}),
        )
        .await;
        fs::rename(&original, tmp.path().join("away")).unwrap();
        scan(&core, &root, 1).await;
        fs::rename(&moved, &original).unwrap();
        let result = scan(&core, &root, 1).await;
        retained(&core, &result["works"][0], &id).await;

        invoke(&core, "library:clearRootIndex", json!({"rootId":1})).await;
        drop(core);
        let core = Core::open(tmp.path().join("state")).unwrap();
        let restored = scan(&core, &root, 1).await;
        assert_eq!(restored["works"][0]["id"], id);
        assert_eq!(restored["works"][0]["progress"], 0.5);
        let lists = invoke(&core, "collection:list", Value::Null).await;
        assert_eq!(lists[0]["workIds"], json!([id]));
        assert_eq!(lists[1]["workIds"], json!([temporary["id"]]));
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
    fs::write(path.join("C.wav"), b"unchanged").unwrap();
    #[cfg(windows)]
    let destination_time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000);
    #[cfg(windows)]
    set_creation_time(&path.join("B.wav"), destination_time);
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
    #[cfg(windows)]
    set_creation_time(&path.join("B.wav"), destination_time);
    let result = scan(&core, &path, 0).await;
    assert_eq!(result["works"][0]["progress"], 0.4);
    assert_eq!(result["works"][0]["lastPlayedRelativePath"], "B.wav");
}

#[tokio::test]
async fn rename_after_enumeration_does_not_discard_the_original_work() {
    let (tmp, core, path) = fixture();
    for name in ["A", "B", "D", "E", "F"] {
        fs::create_dir(path.join(name)).unwrap();
        fs::write(path.join(name).join("track.wav"), b"audio").unwrap();
    }
    let first = scan(&core, &path, 1).await;
    let id = &first["works"][1]["id"];
    annotate(&core, id).await;
    let root = scan::canonical(&path).unwrap();
    let missing = [root.join("B"), root.join("D")];
    let removed = tmp.path().join("removed");
    let waiting = tmp.path().join("waiting");
    core.events(move |channel, data| {
        if channel != "library:workFound" {
            return;
        }
        if data["title"] == "A" {
            // A was already indexed, B is still waiting, D leaves this source.
            // E briefly disappears but returns before the final reconciliation.
            fs::rename(root.join("A"), root.join("Z")).unwrap();
            fs::rename(root.join("B"), root.join("C")).unwrap();
            fs::rename(root.join("D"), &removed).unwrap();
            fs::rename(root.join("E"), &waiting).unwrap();
        } else if data["title"] == "F" {
            fs::rename(&waiting, root.join("E")).unwrap();
        }
    });
    let partial = scan(&core, &path, 1).await;
    assert_eq!(partial["unclassifiedPaths"], json!(missing));
    let cards = partial["works"].as_array().unwrap();
    assert_eq!(cards.len(), 4);
    assert!(cards.iter().any(|w| w["title"] == "Z"));
    retained(&core, cards.iter().find(|w| w["id"] == *id).unwrap(), id).await;
    assert_eq!(
        roots::by_id(&core.db.lock().unwrap(), 1).unwrap()["workCount"],
        4
    );
    drop(core);
    let core = Core::open(tmp.path().join("state")).unwrap();
    let result = scan(&core, &path, 1).await;
    assert_eq!(result["works"].as_array().unwrap().len(), 4);
    retained(&core, &result["works"][0], id).await;
}

#[tokio::test]
async fn a_replacement_arriving_during_scan_cannot_inherit_the_moved_files_history() {
    let (_tmp, core, path) = fixture();
    fs::write(path.join("A.wav"), b"first").unwrap();
    fs::write(path.join("B.wav"), b"original").unwrap();
    fs::create_dir(path.join("notes")).unwrap();
    fs::write(path.join("notes/info.txt"), b"notes").unwrap();
    let first = scan(&core, &path, 1).await;
    let id = &first["works"][1]["id"];
    annotate(&core, id).await;
    let root = path.clone();
    core.events(move |channel, data| {
        if channel == "library:workFound" && data["title"] == "A" {
            fs::rename(root.join("B.wav"), root.join("C.wav")).unwrap();
            fs::write(root.join("B.wav"), b"replacement").unwrap();
        }
    });
    let next = scan(&core, &path, 1).await;
    let cards = next["works"].as_array().unwrap();
    let moved = cards.iter().find(|w| w["id"] == *id).unwrap();
    assert_eq!(moved["lastPlayedRelativePath"], "C.wav");
    retained(&core, moved, id).await;
    let replacement = cards.iter().find(|w| w["title"] == "B").unwrap();
    assert_eq!(replacement["progress"], 0.0);
    assert_eq!(next["unclassifiedPaths"], first["unclassifiedPaths"]);
}

#[cfg(windows)]
fn set_creation_time(path: &Path, time: std::time::SystemTime) {
    use std::os::windows::fs::FileTimesExt;
    fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_times(fs::FileTimes::new().set_created(time))
        .unwrap();
}

async fn rescan_fixture(suffix: &str) -> (TempDir, Arc<Core>, PathBuf, Value) {
    let (tmp, core, path) = fixture();
    let root = scan::canonical(&path).unwrap();
    for name in ["A", "B", "F"] {
        let mut track = root.join(format!("{name}{suffix}"));
        if suffix.is_empty() {
            fs::create_dir(&track).unwrap();
            track.push("track.wav");
        }
        fs::write(&track, name).unwrap();
        #[cfg(windows)]
        if suffix == ".wav" && name == "A" {
            // Adjacent creates can share a timestamp and hide NTFS tunneling.
            set_creation_time(
                &track,
                std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000),
            );
        }
    }
    let before = scan(&core, &root, 1).await;
    annotate(&core, &before["works"][1]["id"]).await;
    (tmp, core, root, before)
}

async fn check_move_during_rescan(
    suffix: &str,
    destination: &str,
    expected: &[&str],
    change: impl Fn(&Path, &str) + Send + Sync + 'static,
) {
    let (tmp, mut core, path, before) = rescan_fixture(suffix).await;
    let id = &before["works"][1]["id"];
    let root = path.clone();
    let item = |name: &str| root.join(format!("{name}{suffix}"));
    let expected: Vec<_> = expected.iter().map(|name| item(name)).collect();
    let destination = json!(item(destination));
    let completed = Arc::new(Mutex::new(Value::Null));
    let log = completed.clone();
    core.events(move |channel, card| {
        if channel == "library:workFound" {
            change(&root, card["title"].as_str().unwrap());
        } else if channel == "library:scanProgress" && card["phase"] == "completed" {
            *log.lock().unwrap() = card;
        }
    });
    for restart in [false, true] {
        if restart {
            drop(core);
            core = Core::open(tmp.path().join("state")).unwrap();
        }
        let result = scan(&core, &path, 1).await;
        let cards = result["works"].as_array().unwrap();
        let mut paths: Vec<_> = cards
            .iter()
            .map(|card| PathBuf::from(card["rootPaths"][0].as_str().unwrap()))
            .collect();
        paths.sort();
        assert_eq!(paths, expected, "restart={restart}");
        if !restart {
            let summary = completed.lock().unwrap();
            assert_eq!(summary["worksFound"], cards.len());
            assert_eq!(
                summary["unclassifiedPaths"],
                result["unclassifiedPaths"].as_array().unwrap().len()
            );
        }
        let moved = cards
            .iter()
            .find(|card| card["rootPaths"][0] == destination)
            .unwrap();
        retained(&core, moved, id).await;
        assert!(cards
            .iter()
            .filter(|card| card["id"] != *id)
            .all(|card| card["progress"] == 0.0));
        assert_eq!(
            roots::by_id(&core.db.lock().unwrap(), 1).unwrap()["workCount"],
            expected.len()
        );
    }
}

#[tokio::test]
async fn rescan_move_to_a_visited_name_keeps_both_identities() {
    for suffix in ["", ".wav"] {
        let changed = std::sync::atomic::AtomicBool::new(false);
        check_move_during_rescan(suffix, "A", &["A", "F", "Z"], move |root, title| {
            if title == "A" && !changed.swap(true, std::sync::atomic::Ordering::SeqCst) {
                let item = |name: &str| root.join(format!("{name}{suffix}"));
                fs::rename(item("A"), item("Z")).unwrap();
                fs::rename(item("B"), item("A")).unwrap();
            }
        })
        .await;
    }
}

#[tokio::test]
async fn a_move_completed_before_rescan_keeps_both_identities_after_restart() {
    let (tmp, mut core, root, before) = rescan_fixture(".wav").await;
    let a = root.join("A.wav");
    let b = root.join("B.wav");
    let z = root.join("Z.wav");
    fs::rename(&a, &z).unwrap();
    fs::rename(&b, &a).unwrap();
    #[cfg(windows)]
    {
        // Also cover hosts where the system tunnel cache has been disabled.
        let original = fs::metadata(&z).unwrap().created().unwrap();
        set_creation_time(&a, original);
    }
    for restart in [false, true] {
        if restart {
            drop(core);
            core = Core::open(tmp.path().join("state")).unwrap();
        }
        let result = scan(&core, &root, 1).await;
        let cards = result["works"].as_array().unwrap();
        assert_eq!(cards.len(), 3);
        let by_path = |path: &Path| {
            cards
                .iter()
                .find(|card| card["rootPaths"][0] == json!(path))
                .unwrap()
        };
        assert_eq!(fs::read(&a).unwrap(), b"B");
        assert_eq!(by_path(&z)["id"], before["works"][0]["id"]);
        assert_eq!(by_path(&z)["progress"], 0.0);
        retained(&core, by_path(&a), &before["works"][1]["id"]).await;
        assert_eq!(by_path(&a)["lastPlayedRelativePath"], "A.wav");
    }
}

#[tokio::test]
async fn rescan_move_to_a_visited_name_precedes_the_replacement_at_the_old_name() {
    check_move_during_rescan("", "A", &["A", "B", "F", "Z"], |root, title| {
        if title == "A" {
            fs::rename(root.join("A"), root.join("Z")).unwrap();
            fs::rename(root.join("B"), root.join("A")).unwrap();
            fs::create_dir(root.join("B")).unwrap();
            fs::write(root.join("B/new.wav"), b"new").unwrap();
        }
    })
    .await;
}

#[tokio::test]
async fn rescan_move_leaving_an_empty_or_non_media_directory_keeps_the_work() {
    for note in [false, true] {
        check_move_during_rescan("", "C", &["A", "C", "F"], move |root, title| {
            if title == "A" {
                #[cfg(unix)]
                let stamp = fs::metadata(root).unwrap().modified().unwrap();
                fs::rename(root.join("B"), root.join("C")).unwrap();
                fs::create_dir(root.join("B")).unwrap();
                if note {
                    fs::write(root.join("B/note.txt"), b"note").unwrap();
                }
                #[cfg(unix)]
                fs::File::open(root).unwrap().set_modified(stamp).unwrap();
            }
        })
        .await;
    }
}

#[tokio::test]
async fn rescan_move_of_a_loose_file_does_not_mark_the_root_offline() {
    check_move_during_rescan(".wav", "C", &["A", "C", "F"], |root, title| {
        if title == "A" {
            fs::rename(root.join("B.wav"), root.join("C.wav")).unwrap();
        }
    })
    .await;
}

#[tokio::test]
async fn rescan_move_of_a_deferred_replacement_uses_its_live_path() {
    check_move_during_rescan(".wav", "C", &["A", "C", "D", "F"], |root, title| {
        if title == "A" {
            fs::rename(root.join("B.wav"), root.join("C.wav")).unwrap();
            fs::write(root.join("B.wav"), b"new").unwrap();
        } else if title == "F" {
            fs::rename(root.join("B.wav"), root.join("D.wav")).unwrap();
        }
    })
    .await;
}

#[tokio::test]
async fn rescan_move_after_the_work_was_indexed_checks_the_reused_path() {
    check_move_during_rescan("", "Z", &["A", "B", "F", "Z"], |root, title| {
        if title == "F" {
            fs::rename(root.join("B"), root.join("Z")).unwrap();
            fs::create_dir(root.join("B")).unwrap();
            fs::write(root.join("B/track.wav"), b"replacement").unwrap();
        }
    })
    .await;
}

#[tokio::test]
async fn a_genuinely_emptied_work_is_still_removed_on_rescan() {
    let (_tmp, core, path) = fixture();
    fs::create_dir(path.join("album")).unwrap();
    fs::write(path.join("album/track.wav"), b"original").unwrap();
    let card = scan(&core, &path, 1).await["works"][0].clone();
    annotate(&core, &card["id"]).await;
    fs::remove_file(path.join("album/track.wav")).unwrap();
    fs::write(path.join("album/note.txt"), b"note").unwrap();
    let after = scan(&core, &path, 1).await;
    assert_eq!(after["works"], json!([]));
    assert_eq!(after["unclassifiedPaths"].as_array().unwrap().len(), 1);
    assert_eq!(
        roots::by_id(&core.db.lock().unwrap(), 1).unwrap()["workCount"],
        0
    );
}

#[tokio::test]
async fn stopping_rename_recovery_keeps_the_latest_card_without_reconciling_old_rows() {
    let (tmp, core, path, before) = rescan_fixture("").await;
    let id = &before["works"][1]["id"];
    let weak = Arc::downgrade(&core);
    let root = path.clone();
    core.events(move |channel, data| {
        if channel != "library:workFound" {
            return;
        }
        if data["title"] == "A" {
            fs::rename(root.join("A"), root.join("Y")).unwrap();
            fs::rename(root.join("B"), root.join("Z")).unwrap();
        } else if data["title"] == "Y" {
            weak.upgrade()
                .unwrap()
                .scan
                .control("library:scanStop", None)
                .unwrap();
        }
    });
    let partial = scan(&core, &path, 1).await;
    assert_eq!(partial["stopped"], true);
    let cards = partial["works"].as_array().unwrap();
    assert_eq!(cards.len(), 2);
    assert!(cards.iter().any(|v| v["title"] == "F"));
    assert!(cards
        .iter()
        .any(|v| v["title"] == "Y" && v["id"] == before["works"][0]["id"]));
    assert_eq!(
        roots::by_id(&core.db.lock().unwrap(), 1).unwrap()["workCount"],
        3
    );
    drop(core);
    let core = Core::open(tmp.path().join("state")).unwrap();
    let after = scan(&core, &path, 1).await;
    let moved = after["works"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["id"] == *id)
        .unwrap();
    retained(&core, moved, id).await;
}

#[tokio::test]
async fn an_unstable_recovery_cannot_overwrite_or_delete_an_unseen_work() {
    for replacement in [true, false] {
        let (tmp, core, path, before) = rescan_fixture("").await;
        let id = &before["works"][1]["id"];
        let root = path.clone();
        let waiting = tmp.path().join("waiting");
        core.events(move |channel, data| {
            if channel != "library:workFound" {
                return;
            }
            if data["title"] == "A" {
                fs::rename(root.join("B"), &waiting).unwrap();
                if replacement {
                    fs::create_dir(root.join("B")).unwrap();
                    fs::write(root.join("B/new.wav"), b"new").unwrap();
                }
                fs::create_dir(root.join("D")).unwrap();
                fs::write(root.join("D/track.wav"), b"new").unwrap();
            } else if data["title"] == "D" {
                // The original returns after the retry listing. Simulate a share
                // with a coarse directory timestamp on Unix.
                #[cfg(unix)]
                let stamp = fs::metadata(&root).unwrap().modified().unwrap();
                fs::rename(&waiting, root.join("C")).unwrap();
                #[cfg(unix)]
                fs::File::open(&root).unwrap().set_modified(stamp).unwrap();
            }
        });
        let result = dispatch(
            &core,
            "library:scan",
            json!({"rootPath":before["rootPath"]}),
        )
        .await;
        assert!(result.is_err());
        drop(core);
        let core = Core::open(tmp.path().join("state")).unwrap();
        let after = scan(&core, &path, 1).await;
        let destination = json!(path.join("C"));
        let moved = after["works"]
            .as_array()
            .unwrap()
            .iter()
            .find(|card| card["rootPaths"][0] == destination)
            .unwrap();
        retained(&core, moved, id).await;
    }
}

#[tokio::test]
async fn a_reused_track_name_cannot_borrow_a_nested_roots_checkpoint() {
    let (tmp, core, path) = fixture();
    let album = path.join("A");
    let moved = path.join("Z");
    fs::create_dir(&album).unwrap();
    fs::write(album.join("voice.wav"), b"original").unwrap();
    let parent = scan(&core, &path, 1).await;
    let id = &parent["works"][0]["id"];
    let child = scan(&core, &album, 0).await;
    let nested = &child["works"][0]["id"];
    annotate(&core, id).await;
    fs::rename(&album, &moved).unwrap();
    fs::create_dir(&album).unwrap();
    fs::write(album.join("voice.wav"), b"replacement").unwrap();

    let result = dispatch(
        &core,
        "library:scan",
        json!({"rootPath":parent["rootPath"]}),
    )
    .await;
    assert!(result.unwrap_err().contains("播放记录"));
    // Resolve the path collision without clearing either index.
    fs::rename(album.join("voice.wav"), album.join("fresh.wav")).unwrap();
    let resumed = scan(&core, &path, 1).await;
    let cards = resumed["works"].as_array().unwrap();
    assert_eq!(cards.len(), 2);
    retained(&core, cards.iter().find(|w| w["id"] == *id).unwrap(), id).await;
    assert_eq!(
        cards.iter().find(|w| w["id"] != *id).unwrap()["progress"],
        0.0
    );

    // Even if the parent index is cleared, returning the original child
    // directory must restore its own checkpoint at the old path.
    invoke(&core, "library:clearRootIndex", json!({"rootId":1})).await;
    fs::rename(&album, tmp.path().join("replacement")).unwrap();
    fs::rename(&moved, &album).unwrap();
    drop(core);
    let core = Core::open(tmp.path().join("state")).unwrap();
    let restored = scan(&core, &album, 0).await;
    assert_eq!(restored["works"][0]["id"], *nested);
    assert_eq!(restored["works"][0]["progress"], 0.5);
    let track = scan::canonical(&album.join("voice.wav")).unwrap();
    assert_eq!(
        invoke(&core, "playback:getState", json!(track)).await["positionMs"],
        5000
    );
}
