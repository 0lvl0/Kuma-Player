use super::*;
use std::fs;
use tempfile::{tempdir, TempDir};

mod catalog;
mod identity;
mod local_roots;
mod queue_rename;
mod read_only;

fn fixture() -> (TempDir, Arc<Core>, PathBuf) {
    let tmp = tempdir().unwrap();
    let core = Core::open(tmp.path().join("state")).unwrap();
    let dir = tmp.path().join("music");
    fs::create_dir(&dir).unwrap();
    (tmp, core, dir)
}

async fn invoke(core: &Arc<Core>, action: &str, payload: Value) -> Value {
    dispatch(core, action, payload)
        .await
        .unwrap_or_else(|e| panic!("{action}: {e}"))
}

async fn scan(core: &Arc<Core>, path: &Path, depth: u8) -> Value {
    allow_scan(core, path).unwrap();
    invoke(
        core,
        "library:scan",
        json!({"rootPath":path,"workDirectoryDepth":depth}),
    )
    .await
}

#[tokio::test]
async fn mobile_history_and_queue_reads_stay_scoped_to_live_works() {
    let (_tmp, core, path) = fixture();
    for name in ["a.wav", "b.wav", "c.wav"] {
        fs::write(path.join(name), b"audio").unwrap();
    }
    let result = scan(&core, &path, 1).await;
    let cards = result["works"].as_array().unwrap();
    let ids: Vec<_> = cards.iter().map(|c| c["id"].clone()).collect();
    assert_eq!(ids.len(), 3);
    let query = |value| async { core.dispatch("library:listWorks", value).await };
    assert_eq!(query(json!({"recentOnly":true})).await.unwrap(), json!([]));
    {
        let db = core.db.lock().unwrap();
        db.execute(
            "UPDATE works SET progress=0.5 WHERE stable_id=?",
            [ids[0].as_str().unwrap()],
        )
        .unwrap();
        db.execute(
            "UPDATE works SET last_played_at='2026-12-01' WHERE stable_id=?",
            [ids[1].as_str().unwrap()],
        )
        .unwrap();
    }
    let recent = query(json!({"recentOnly":true})).await.unwrap();
    assert_eq!(recent.as_array().unwrap().len(), 2);
    assert_eq!(recent[0]["id"], ids[1]);
    assert_eq!(recent[1]["id"], ids[0]);
    assert_eq!(recent[0]["filesDeferred"], true);
    let selected = json!({"queueWorkIds":[ids[2],ids[2],"missing"]});
    let rows = query(selected.clone()).await.unwrap();
    assert_eq!(rows.as_array().unwrap().len(), 1);
    assert_eq!(rows[0]["id"], ids[2]);
    assert_eq!(rows[0]["filesDeferred"], false);
    assert_eq!(rows[0]["mediaFiles"].as_array().unwrap().len(), 1);
    assert!(rows[0]["mediaFiles"][0]["url"]
        .as_str()
        .unwrap()
        .starts_with("http://127.0.0.1:"));
    assert_eq!(
        query(Value::Null).await.unwrap().as_array().unwrap().len(),
        3
    );
    assert_eq!(query(json!({"queueWorkIds":[]})).await.unwrap(), json!([]));
    for invalid in [Value::Null, json!(3), json!([""]), json!(vec!["a"; 33])] {
        assert!(query(json!({"queueWorkIds":invalid})).await.is_err());
    }
    core.db
        .lock()
        .unwrap()
        .execute("UPDATE library_roots SET status='removed'", [])
        .unwrap();
    assert_eq!(query(selected).await.unwrap(), json!([]));
    assert_eq!(query(json!({"recentOnly":true})).await.unwrap(), json!([]));
}

#[tokio::test]
async fn rescans_repair_empty_and_damaged_manifests_without_emitting_phantom_works() {
    let (_tmp, core, path) = fixture();
    for folder in ["empty", "notes", "album/rj23"] {
        fs::create_dir_all(path.join(folder)).unwrap();
    }
    fs::write(path.join("notes/info.txt"), "notes").unwrap();
    fs::write(path.join("album/rj23/song.FLAC"), "audio").unwrap();
    fs::write(path.join("clip.MKV"), "video").unwrap();
    let events = Arc::new(Mutex::new(Vec::new()));
    let log = events.clone();
    core.events(move |channel, data| match channel {
        "library:workFound" => log.lock().unwrap().push(data["id"].clone()),
        "library:scanProgress" if data["phase"] != "scanning" => log.lock().unwrap().push(data),
        _ => {}
    });
    let first = scan(&core, &path, 1).await;
    let cards = first["works"].as_array().unwrap();
    assert_eq!(cards.len(), 2);
    let album = cards.iter().find(|c| c["workKind"] == "folder").unwrap();
    assert_eq!(album["audioCount"], 1);
    assert!(album["rjCode"].is_null()); // Only the top-level folder supplies the code.
    assert!(cards
        .iter()
        .any(|c| c["workKind"] == "single_file" && c["videoCount"] == 1));
    for invalid in ["[]", "{broken"] {
        events.lock().unwrap().clear();
        let changed = core
            .db
            .lock()
            .unwrap()
            .execute(
                "UPDATE directory_cache SET files=? WHERE files != '[]'",
                [invalid],
            )
            .unwrap();
        assert_eq!(changed, 1);
        let result = scan(&core, &path, 1).await;
        let events = events.lock().unwrap();
        assert_eq!(events.len(), 4);
        assert_eq!(events[0]["phase"], "started");
        assert_eq!(events[1], cards[0]["id"]);
        assert_eq!(events[2], cards[1]["id"]);
        assert_eq!(events[3]["phase"], "completed");
        assert_eq!(events[3]["worksFound"], 2);
        assert_eq!(events[3]["unclassifiedPaths"], 1);
        assert!(result["works"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == album["id"] && c["audioCount"] == 1));
        let manifest: String = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT files FROM directory_cache WHERE files != '[]'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let entries: Value = serde_json::from_str(&manifest).unwrap();
        assert_eq!(entries[0]["relative"], "rj23/song.FLAC");
    }
}

#[tokio::test]
async fn scan_defers_file_manifests_and_reloads_only_the_selected_work() {
    let (_tmp, core, path) = fixture();
    let album = path.join("RJ42 sample");
    fs::create_dir_all(album.join("CD 1")).unwrap();
    fs::write(album.join("CD 1/01 Ü_%.mp3"), b"abc").unwrap();
    fs::write(album.join("CD 1/Track1.lrc"), b"[00:01]Hello").unwrap();
    fs::write(album.join("small.png"), b"small").unwrap();
    fs::write(album.join("CD 1/jacket.jpg"), b"jacket").unwrap();
    fs::write(path.join("other.wav"), b"def").unwrap();
    fs::write(path.join("readme.txt"), b"ignored").unwrap();

    assert!(dispatch(&core, "library:scan", json!({"rootPath":path}))
        .await
        .is_err());
    let result = scan(&core, &path, 1).await;
    assert_eq!(result["unclassifiedPaths"].as_array().unwrap().len(), 1);
    assert_eq!(result["works"].as_array().unwrap().len(), 2);
    assert_eq!(result["works"][0]["workKind"], "single_file");
    let card = &result["works"][1];
    assert_eq!(card["id"], "local:root-1:folder:RJ42%20sample");
    assert_eq!(card["rjCode"], "RJ42");
    assert_eq!(card["imageCount"], 2);
    assert_eq!(card["audioCount"], 1);
    assert_eq!(card["hasSubtitles"], true);
    assert_eq!(card["mediaFiles"], json!([]));
    assert_eq!(card["subtitleFiles"], json!([]));
    assert_eq!(card["filesDeferred"], true);
    assert!(card["coverPath"].as_str().unwrap().ends_with(".jpg"));
    let detail = invoke(&core, "library:workFiles", card["id"].clone()).await;
    let audio = &detail["mediaFiles"][0];
    assert_eq!(audio["type"], "audio");
    assert_eq!(audio["matchedSubtitle"]["relativePath"], "CD 1/Track1.lrc");
    assert_eq!(audio["sizeBytes"], 3);
    assert!(audio["url"]
        .as_str()
        .unwrap()
        .starts_with("http://127.0.0.1:"));
    assert!(owns_file(
        &core.db.lock().unwrap(),
        audio["path"].as_str().unwrap()
    ));
    assert_eq!(
        invoke(&core, "library:searchMedia", json!("ü_%")).await,
        json!([card["id"]])
    );
    assert_eq!(
        invoke(&core, "library:searchMedia", json!("Track1.lrc")).await,
        json!([])
    );
    let multi = json!({"terms":["title only","Ü_%","jacket","Track1.lrc","01"]});
    assert_eq!(
        invoke(&core, "library:searchMedia", multi.clone()).await,
        json!([[
            card["id"],
            [[1, "01 Ü_%.mp3"], [2, null], [4, "01 Ü_%.mp3"]]
        ]])
    );
    core.db
        .lock()
        .unwrap()
        .execute("DELETE FROM file_search", [])
        .unwrap();
    assert_eq!(
        invoke(&core, "library:searchMedia", multi).await,
        json!([[
            card["id"],
            [[1, "01 Ü_%.mp3"], [2, null], [4, "01 Ü_%.mp3"]]
        ]])
    );
    let repeated = invoke(
        &core,
        "library:scan",
        json!({"rootPath":result["rootPath"]}),
    )
    .await;
    assert_eq!(repeated, result);
    let db = core.db.lock().unwrap();
    // Deliberately make access to media files impossible. The card query
    // should continue working solely from summary columns.
    let tx = db.unchecked_transaction().unwrap();
    tx.execute_batch("DROP TABLE media_files; DROP TABLE playback_positions;")
        .unwrap();
    assert_eq!(
        files::list(&core, &tx).unwrap().as_array().unwrap().len(),
        2
    );
}

#[tokio::test]
async fn blank_title_does_not_replace_the_name_or_mark_it_as_a_manual_override() {
    let (_tmp, core, path) = fixture();
    fs::write(path.join("track.mp3"), b"audio").unwrap();
    let scanned = scan(&core, &path, 0).await;
    let id = &scanned["works"][0]["id"];
    let before = invoke(&core, "library:listWorks", Value::Null).await;
    for empty in ["", "   ", "\t　"] {
        let result = dispatch(
            &core,
            "library:updateWork",
            json!({"stableId":id,"title":empty}),
        )
        .await;
        assert!(result.is_err());
        assert_eq!(
            invoke(&core, "library:listWorks", Value::Null).await,
            before
        );
    }
}

#[tokio::test]
async fn local_edits_resume_and_collections_survive_rescan_and_restart() {
    let (tmp, core, path) = fixture();
    fs::write(path.join("music.mp3"), b"sound").unwrap();
    let result = scan(&core, &path, 0).await;
    let id = &result["works"][0]["id"];
    assert_eq!(id, "local:root-1:folder:.");
    let detail = invoke(&core, "library:workFiles", id.clone()).await;
    let track = &detail["mediaFiles"][0]["path"];
    invoke(
        &core,
        "playback:saveState",
        json!({"filePath":track,"positionMs":4000,"durationMs":10000}),
    )
    .await;
    invoke(
        &core,
        "library:updateWork",
        json!({"stableId":id,"title":"试听","creator":"作者","tags":["舒缓"]}),
    )
    .await;
    invoke(&core, "favorite:set", json!({"id":id,"liked":true})).await;
    let list = invoke(&core, "collection:create", json!({"name":" 日常 "})).await;
    assert_eq!(list["name"], "日常");
    for added in [true, false] {
        let result = invoke(
            &core,
            "collection:addWork",
            json!({"collectionId":list["id"],"workId":id}),
        )
        .await;
        assert_eq!(result["added"], added);
    }
    let rescanned = scan(&core, &path, 0).await;
    assert_eq!(rescanned["works"][0]["title"], "试听");
    assert_eq!(
        rescanned["works"][0]["metadataJson"]["genres"],
        json!(["舒缓"])
    );
    drop(core);
    let core = Core::open(tmp.path().join("state")).unwrap();
    let cards = invoke(&core, "library:listWorks", Value::Null).await;
    assert_eq!(cards[0]["progress"], 0.4);
    assert_eq!(cards[0]["lastPlayedRelativePath"], "music.mp3");
    invoke(&core, "library:clearRootIndex", json!({"rootId":1})).await;
    assert!(dispatch(&core, "library:workFiles", id.clone())
        .await
        .is_err());
    assert!(dispatch(
        &core,
        "library:scan",
        json!({"rootPath":result["rootPath"]})
    )
    .await
    .is_err());
    assert!(!owns_file(
        &core.db.lock().unwrap(),
        track.as_str().unwrap()
    ));
    assert_eq!(
        invoke(&core, "playback:getState", track.clone()).await["positionMs"],
        4000
    );
    assert_eq!(
        invoke(&core, "favorite:list", Value::Null).await[0]["id"],
        *id
    );
    assert_eq!(
        invoke(&core, "collection:list", Value::Null).await[0]["workIds"],
        json!([id])
    );
    assert_eq!(scan(&core, &path, 0).await["works"][0]["progress"], 0.4);
}

#[tokio::test]
async fn scan_depth_change_requires_clearing_only_a_populated_index() {
    let (_tmp, core, path) = fixture();
    assert_eq!(scan(&core, &path, 0).await["works"], json!([]));
    fs::create_dir(path.join("Album")).unwrap();
    fs::write(path.join("Album/song.mp3"), b"audio").unwrap();
    for depth in [1, 0] {
        let first = scan(&core, &path, depth).await;
        let id = &first["works"][0]["id"];
        invoke(
            &core,
            "library:updateWork",
            json!({"stableId":id,"title":"自编标题","creator":"作者","tags":["睡前"]}),
        )
        .await;
        allow_scan(&core, &path).unwrap();
        let error = dispatch(
            &core,
            "library:scan",
            json!({"rootPath":path,"workDirectoryDepth":1-depth}),
        )
        .await
        .unwrap_err();
        assert!(error.contains("移除索引") && error.contains("手动编辑"));
        let root = roots::by_id(&core.db.lock().unwrap(), 1).unwrap();
        assert_eq!(root["workDirectoryDepth"], depth);
        assert_eq!(root["workCount"], 1);
        let rescanned = scan(&core, &path, depth).await;
        let card = &rescanned["works"][0];
        assert_eq!(card["id"], *id);
        assert_eq!(card["title"], "自编标题");
        assert_eq!(card["creator"], "作者");
        assert_eq!(card["metadataJson"]["genres"], json!(["睡前"]));
        invoke(&core, "library:clearRootIndex", json!({"rootId":1})).await;
    }
}

#[tokio::test]
async fn rescan_refreshes_folder_artwork_after_edits_and_keeps_downloaded_covers() {
    let (_tmp, core, path) = fixture();
    fs::write(path.join("song.mp3"), b"audio").unwrap();
    fs::write(path.join("cover.jpg"), b"old").unwrap();
    let first = scan(&core, &path, 0).await;
    let id = &first["works"][0]["id"];
    invoke(
        &core,
        "library:updateWork",
        json!({"stableId":id,"title":"自编标题"}),
    )
    .await;
    let saved_cover = || {
        core.db
            .lock()
            .unwrap()
            .query_row("SELECT cover_path FROM works", [], |r| {
                r.get::<_, Option<String>>(0)
            })
            .unwrap()
            .map(PathBuf::from)
    };
    let original = saved_cover().unwrap();
    let renamed = original.with_file_name("new.jpg");
    fs::rename(&original, &renamed).unwrap();
    let updated = scan(&core, &path, 0).await;
    assert_eq!(updated["works"][0]["title"], "自编标题");
    assert_eq!(saved_cover().as_ref(), Some(&renamed));
    // Older versions could already have stored the stale path with a fresh digest.
    core.db
        .lock()
        .unwrap()
        .execute("UPDATE works SET cover_path=?", [original.to_str()])
        .unwrap();
    scan(&core, &path, 0).await;
    assert_eq!(saved_cover().as_ref(), Some(&renamed));
    fs::remove_file(&renamed).unwrap();
    scan(&core, &path, 0).await;
    assert_eq!(saved_cover(), None);
    let cached = core.data_dir.join("covers/RJ123456.jpg");
    fs::create_dir_all(cached.parent().unwrap()).unwrap();
    fs::write(&cached, b"download").unwrap();
    core.db
        .lock()
        .unwrap()
        .execute("UPDATE works SET cover_path=?", [cached.to_str()])
        .unwrap();
    fs::write(original, b"folder").unwrap();
    scan(&core, &path, 0).await;
    assert_eq!(saved_cover(), Some(cached));
}

#[tokio::test]
async fn rescan_refreshes_sizes_when_directory_time_is_unchanged() {
    let (_tmp, core, path) = fixture();
    let track = path.join("song.mp3");
    fs::write(&track, b"abc").unwrap();
    let first = scan(&core, &path, 0).await;
    let id = &first["works"][0]["id"];
    #[cfg(unix)]
    let stamp = fs::metadata(&path).unwrap().modified().unwrap();
    fs::write(&track, b"abcdef").unwrap();
    #[cfg(unix)]
    fs::File::open(&path).unwrap().set_modified(stamp).unwrap();
    scan(&core, &path, 0).await;
    let detail = invoke(&core, "library:workFiles", id.clone()).await;
    assert_eq!(detail["mediaFiles"][0]["sizeBytes"], 6);
    let manifest: String = core
        .db
        .lock()
        .unwrap()
        .query_row("SELECT files FROM directory_cache", [], |r| r.get(0))
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&manifest).unwrap()[0]["size"],
        6
    );
}

#[tokio::test]
async fn vanished_top_level_work_does_not_abort_remaining_scan() {
    let (tmp, core, path) = fixture();
    for name in ["a", "b", "c"] {
        fs::create_dir(path.join(name)).unwrap();
        fs::write(path.join(name).join("track.mp3"), b"music").unwrap();
    }
    let disappearing = path.join("b");
    let moved = tmp.path().join("moved");
    // Recovery may emit the card for a again. The user only moved b once.
    let move_once = std::sync::Once::new();
    core.events(move |channel, data| {
        if channel == "library:workFound" && data["title"] == "a" {
            move_once.call_once(|| fs::rename(&disappearing, &moved).unwrap());
        }
    });
    let result = scan(&core, &path, 1).await;
    let mut titles: Vec<_> = result["works"]
        .as_array()
        .unwrap()
        .iter()
        .map(|card| card["title"].as_str().unwrap())
        .collect();
    titles.sort_unstable();
    assert_eq!(titles, ["a", "c"]);
    assert_eq!(
        result["unclassifiedPaths"],
        json!([scan::canonical(&path).unwrap().join("b")])
    );
    assert_eq!(
        roots::by_id(&core.db.lock().unwrap(), 1).unwrap()["status"],
        "available"
    );
}

#[tokio::test]
async fn cancelled_scan_keeps_the_old_index_and_completed_scan_reconciles_it() {
    let (_tmp, core, path) = fixture();
    for name in ["one", "two", "three"] {
        fs::create_dir(path.join(name)).unwrap();
        fs::write(path.join(name).join("track.mp3"), b"music").unwrap();
    }
    let first = scan(&core, &path, 1).await;
    fs::rename(path.join("two"), path.join("renamed")).unwrap();
    let weak = Arc::downgrade(&core);
    let (send, mut receive) = tokio::sync::mpsc::unbounded_channel();
    let paused = std::sync::atomic::AtomicBool::new(false);
    core.events(move |channel, data| {
        if channel == "library:workFound"
            && !paused.swap(true, std::sync::atomic::Ordering::Relaxed)
        {
            weak.upgrade()
                .unwrap()
                .scan
                .control("library:scanPause", None)
                .unwrap();
        }
        if channel == "library:scanProgress" && data["phase"] == "paused" {
            let _ = send.send(());
        }
    });
    let task_core = core.clone();
    let payload = json!({"rootPath":first["rootPath"]});
    let run = payload.clone();
    let worker = tokio::spawn(async move { invoke(&task_core, "library:scan", run).await });
    let event = tokio::time::timeout(Duration::from_secs(4), receive.recv()).await;
    invoke(&core, "library:scanStop", Value::Null).await;
    assert!(event.is_ok());
    assert_eq!(worker.await.unwrap()["stopped"], true);
    let during = invoke(&core, "library:listWorks", Value::Null).await;
    assert!(during
        .as_array()
        .unwrap()
        .iter()
        .any(|w| w["title"] == "two"));
    invoke(&core, "library:scan", payload).await;
    let after = invoke(&core, "library:listWorks", Value::Null).await;
    assert!(!after
        .as_array()
        .unwrap()
        .iter()
        .any(|w| w["title"] == "two"));
    assert!(after
        .as_array()
        .unwrap()
        .iter()
        .any(|w| w["title"] == "renamed"));
}

#[tokio::test]
async fn mobile_import_pauses_mid_file_and_stop_discards_only_its_own_batch() {
    let (_dir, core, library) = fixture();
    let source = library.join("album.wav");
    let data = vec![8; 1024 * 1024];
    fs::write(&source, &data).unwrap();
    let previous = scan(&core, &library, 1).await;
    let weak = Arc::downgrade(&core);
    let (send, mut receive) = tokio::sync::mpsc::unbounded_channel();
    core.events(move |channel, data| {
        if channel != "library:scanProgress" {
            return;
        }
        if data["phase"] == "copying" && data["copiedBytes"].as_u64().is_some_and(|n| n > 0) {
            weak.upgrade()
                .unwrap()
                .scan
                .control("library:scanPause", data["batch"].as_u64())
                .unwrap();
        }
        if data["phase"] == "paused" {
            let _ = send.send(data);
        }
    });
    let owner = core.clone();
    let input = source.clone();
    let worker = tokio::spawn(async move {
        import_files(
            &owner,
            vec![input],
            None,
            |_| Ok("album.wav".into()),
            |file, _| Ok(Some(fs::File::open(file).unwrap())),
        )
        .await
    });
    let paused = tokio::time::timeout(Duration::from_secs(4), receive.recv()).await;
    let Ok(Some(paused)) = paused else {
        invoke(&core, "library:scanStop", Value::Null).await;
        panic!("复制未暂停");
    };
    assert!(paused["copiedBytes"].as_u64().unwrap() < data.len() as u64);
    assert!(!worker.is_finished());
    let storage = core.data_dir.join("imports");
    let batch = fs::read_dir(&storage)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let partial = batch.join("album/album.wav");
    assert_eq!(fs::metadata(&partial).unwrap().len(), paused["copiedBytes"]);
    let another = dispatch(
        &core,
        "library:scan",
        json!({"rootPath":previous["rootPath"]}),
    )
    .await;
    invoke(&core, "library:scanStop", json!({"batch":paused["batch"]})).await;
    let result = worker.await.unwrap().unwrap();
    assert!(another.is_err());
    assert_eq!(result["stopped"], true);
    assert_eq!(result["works"], json!([]));
    assert!(!batch.exists());
    assert_eq!(fs::read(source).unwrap(), data);
    assert_eq!(core.setting("library.rootPath"), previous["rootPath"]);
    assert_eq!(
        invoke(&core, "library:listWorks", Value::Null)
            .await
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn mobile_import_resumes_and_keeps_its_batch_through_indexing() {
    let (_dir, core, library) = fixture();
    let source = library.join("track.mp3");
    fs::write(&source, vec![5; 900_000]).unwrap();
    let weak = Arc::downgrade(&core);
    let events = Arc::new(Mutex::new(Vec::new()));
    let log = events.clone();
    core.events(move |channel, data| {
        if channel != "library:scanProgress" {
            return;
        }
        let owner = weak.upgrade().unwrap();
        let batch = data["batch"].as_u64().unwrap();
        let phase = data["phase"].as_str().unwrap();
        let mut log = log.lock().unwrap();
        if phase == "copying" && data["copiedBytes"] != 0 && !log.iter().any(|(_, p)| p == "paused")
        {
            owner
                .scan
                .control("library:scanPause", Some(batch))
                .unwrap();
        } else if phase == "paused" {
            owner
                .scan
                .control("library:scanResume", Some(batch))
                .unwrap();
        } else if phase == "started" {
            owner
                .scan
                .control("library:scanStop", Some(batch - 1))
                .unwrap();
        }
        log.push((batch, phase.to_owned()));
    });
    let result = import_files(
        &core,
        vec![source.clone()],
        None,
        |_| Ok("track.mp3".into()),
        |file, _| Ok(Some(fs::File::open(file).unwrap())),
    )
    .await
    .unwrap();
    assert_eq!(result["works"].as_array().unwrap().len(), 1);
    let copied = Path::new(result["rootPath"].as_str().unwrap()).join("track.mp3");
    assert_eq!(fs::read(copied).unwrap(), fs::read(source).unwrap());
    let log = events.lock().unwrap();
    assert!(log.iter().all(|(batch, _)| *batch == log[0].0));
    assert!(log.iter().any(|(_, p)| p == "paused"));
    assert_eq!(log.last().unwrap().1, "completed");
}

#[tokio::test]
async fn mobile_import_stop_at_index_start_rolls_back_the_new_empty_root() {
    let (_dir, core, library) = fixture();
    let source = library.join("file.mp3");
    fs::write(&source, b"music").unwrap();
    let old = scan(&core, &library, 1).await;
    let weak = Arc::downgrade(&core);
    core.events(move |event, data| {
        if event == "library:scanProgress" && data["phase"] == "started" {
            weak.upgrade()
                .unwrap()
                .scan
                .control("library:scanStop", data["batch"].as_u64())
                .unwrap();
        }
    });
    let result = import_files(
        &core,
        vec![source],
        None,
        |_| Ok("file.mp3".into()),
        |file, _| Ok(Some(fs::File::open(file).unwrap())),
    )
    .await
    .unwrap();
    assert_eq!(result["stopped"], true);
    assert!(result["rootPath"].is_null());
    assert_eq!(core.setting("library.rootPath"), old["rootPath"]);
    assert_eq!(
        fs::read_dir(core.data_dir.join("imports")).unwrap().count(),
        0
    );
    assert_eq!(
        invoke(&core, "library:listRoots", Value::Null)
            .await
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn mobile_import_copy_error_keeps_unselected_entries_and_rejects_duplicates() {
    let (_dir, core, _) = fixture();
    let result = import_files(
        &core,
        vec![1, 2],
        None,
        |_| Ok("file.mp3".into()),
        |_, _| panic!("duplicated names must be rejected before copying"),
    )
    .await;
    assert!(result.unwrap_err().contains("重名"));
    let result = import_files(
        &core,
        vec![1, 2],
        None,
        |n| Ok(format!("{n}.mp3").into()),
        |_, path| {
            fs::write(path.with_file_name("2.mp3"), b"unrelated").unwrap();
            Err("模拟读取失败".into())
        },
    )
    .await;
    assert!(result.unwrap_err().contains("模拟读取失败"));
    let batch = fs::read_dir(core.data_dir.join("imports"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert!(!batch.join("1/1.mp3").exists());
    assert_eq!(fs::read(batch.join("1/2.mp3")).unwrap(), b"unrelated");
}

#[tokio::test]
async fn failed_mobile_import_never_discards_a_committed_work_or_an_external_path() {
    let (_dir, core, library) = fixture();
    let storage = core.data_dir.join("imports");
    let path = storage.join("1".repeat(32)).join("album");
    fs::create_dir_all(&path).unwrap();
    fs::write(path.join("a.wav"), b"sound").unwrap();
    let previous = json!(library);
    let registered = scan::canonical(&path).unwrap();
    let selected = [PathBuf::from("a.wav")];
    roots::register_local(
        &core.db.lock().unwrap(),
        registered.to_str().unwrap(),
        "local",
        0,
    )
    .unwrap();
    core.set_setting("library.rootPath", &json!(registered))
        .unwrap();
    discard_failed_import(&core, &path, &selected, &[], &previous).unwrap();
    assert_eq!(core.setting("library.rootPath"), previous);
    assert!(!path.exists());
    assert!(discard_failed_import(&core, &library, &selected, &[], &previous).is_err());
    assert!(library.exists());
    let other = storage.join("2".repeat(32)).join("album");
    fs::create_dir_all(&other).unwrap();
    let sibling = other.parent().unwrap().join("user.txt");
    fs::write(&sibling, b"keep").unwrap();
    fs::write(other.join("a.wav"), b"partial").unwrap();
    fs::write(other.join("b.wav"), b"keep").unwrap();
    assert!(discard_failed_import(
        &core,
        &other,
        &[PathBuf::from("../user.txt")],
        &[],
        &previous
    )
    .is_err());
    discard_failed_import(&core, &other, &selected, &[], &previous).unwrap();
    assert!(!other.join("a.wav").exists());
    assert_eq!(fs::read(sibling).unwrap(), b"keep");
    assert_eq!(fs::read(other.join("b.wav")).unwrap(), b"keep");
    fs::create_dir_all(&path).unwrap();
    fs::write(path.join("a.wav"), b"sound").unwrap();
    scan(&core, &path, 0).await;
    discard_failed_import(&core, &path, &selected, &[], &previous).unwrap();
    assert_eq!(fs::read(path.join("a.wav")).unwrap(), b"sound");
}

#[tokio::test]
async fn historic_folder_times_and_root_cleanup_keep_sibling_manifests() {
    let (_dir, core, parent) = fixture();
    // Literal SQL wildcards must not expand the cleanup to sibling paths.
    let root = parent.join("archive_%");
    let leaf = root.join("old");
    fs::create_dir_all(&leaf).unwrap();
    fs::write(leaf.join("a.mp3"), b"track").unwrap();
    #[cfg(unix)]
    fs::File::open(&leaf)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH - Duration::from_secs(86400))
        .unwrap();
    let scanned = scan(&core, &root, 1).await;
    assert_eq!(scanned["works"].as_array().unwrap().len(), 1);
    let sibling = format!("{}-sibling", scanned["rootPath"].as_str().unwrap());
    let sibling = PathBuf::from(sibling).join("other");
    {
        let db = core.db.lock().unwrap();
        #[cfg(unix)]
        assert!(db
            .query_row("SELECT modified FROM directory_cache", [], |row| row
                .get::<_, String>(0))
            .unwrap()
            .starts_with('-'));
        db.execute(
            "INSERT INTO directory_cache VALUES (?, '1', '[]')",
            [sibling.to_str()],
        )
        .unwrap();
    }
    invoke(&core, "library:clearRootIndex", json!({"rootId":1})).await;
    let db = core.db.lock().unwrap();
    assert_eq!(
        db.query_row("SELECT group_concat(path) FROM directory_cache", [], |r| {
            r.get::<_, String>(0)
        })
        .unwrap(),
        sibling.to_str().unwrap()
    );
}

#[tokio::test]
async fn queued_catalog_work_never_blocks_scan_or_cleanup_and_is_deduplicated() {
    let (_dir, core, path) = fixture();
    for n in 0..64 {
        fs::write(path.join(format!("RJ{:06}.wav", 123400 + n)), b"sound").unwrap();
    }
    // Model a manual sync and a cleanup already queued behind it. No worker
    // should call the network while the writer is waiting.
    let active = core.scan.pending.read().await;
    let ids: Vec<_> = (0..64)
        .map(|n| format!("local:root-1:single_file:RJ{:06}.wav", 123400 + n))
        .collect();
    let cleanup = dispatch(
        &core,
        "library:clearPendingMetadataWorks",
        json!({"stableIds":ids}),
    );
    tokio::pin!(cleanup);
    assert!(futures_util::poll!(&mut cleanup).is_pending());
    let result = tokio::time::timeout(Duration::from_secs(5), scan(&core, &path, 1))
        .await
        .unwrap();
    let first = &result["works"][0]["id"];
    assert!(ids.iter().any(|s| first == s));
    let again = scan(&core, &path, 1).await;
    assert_eq!(again["works"].as_array().unwrap().len(), 64);
    let jobs = || {
        core.db
            .lock()
            .unwrap()
            .query_row(
                "SELECT count(*),coalesce(sum(claimed),0) FROM pending_metadata",
                [],
                |r| Ok((r.get::<_, usize>(0)?, r.get::<_, usize>(1)?)),
            )
            .unwrap()
    };
    tokio::time::timeout(Duration::from_secs(2), async {
        while jobs().1 < 4 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(jobs(), (64, 4));
    invoke(
        &core,
        "library:updateWork",
        json!({"stableId":first,"title":"手工保留"}),
    )
    .await;
    drop(active);
    let cleared = tokio::time::timeout(Duration::from_secs(2), cleanup)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cleared["removed"], 63);
    assert!(jobs().0 <= 1);
    let works = invoke(&core, "library:listWorks", Value::Null).await;
    assert_eq!(works[0]["title"], "手工保留");
    invoke(&core, "library:clearRootIndex", json!({"rootId":1})).await;
    assert_eq!(jobs(), (0, 0));
}

#[tokio::test]
async fn stopping_scan_with_pending_metadata_cancels_only_its_own_batch() {
    let (dir, core, path) = fixture();
    let _writer = core.scan.pending.write().await;
    fs::write(path.join("RJ123456.wav"), b"sound").unwrap();
    scan(&core, &path, 1).await;
    let other = dir.path().join("other");
    fs::create_dir(&other).unwrap();
    fs::write(other.join("RJ123457.wav"), b"sound").unwrap();
    let weak = Arc::downgrade(&core);
    core.events(move |event, _| {
        if event == "library:workFound" {
            weak.upgrade()
                .unwrap()
                .scan
                .control("library:scanStop", None)
                .unwrap();
        }
    });
    assert_eq!(scan(&core, &other, 1).await["stopped"], true);
    let db = core.db.lock().unwrap();
    assert_eq!(
        db.query_row(
            "SELECT group_concat(batch) FROM pending_metadata",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "1"
    );
}

#[tokio::test]
async fn unavailable_path_preserves_files_and_pending_cleanup_targets_only_unedited_rj() {
    let (tmp, core, path) = fixture();
    for name in ["RJ01", "RJ02", "other"] {
        fs::create_dir(path.join(name)).unwrap();
        fs::write(path.join(name).join("sound.mp3"), b"sound").unwrap();
    }
    let result = scan(&core, &path, 1).await;
    fs::rename(&path, tmp.path().join("moved")).unwrap();
    assert!(dispatch(
        &core,
        "library:scan",
        json!({"rootPath":result["rootPath"]})
    )
    .await
    .is_err());
    let roots = invoke(
        &core,
        "library:listRoots",
        json!({"checkReachability":false}),
    )
    .await;
    assert_eq!(roots[0]["status"], "unreachable");
    assert_eq!(roots[0]["workCount"], 3);
    fs::rename(tmp.path().join("moved"), &path).unwrap();
    let connected = invoke(&core, "library:reconnectRoot", json!({"rootId":1})).await;
    assert_eq!(connected["connected"], true);
    let ids = result["works"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| &w["id"])
        .collect::<Vec<_>>();
    invoke(
        &core,
        "library:updateWork",
        json!({"stableId":ids[0],"tags":["test"]}),
    )
    .await;
    assert_eq!(
        invoke(
            &core,
            "library:clearPendingMetadataWorks",
            json!({"stableIds":ids})
        )
        .await["removed"],
        1
    );
    assert_eq!(
        invoke(&core, "library:listWorks", Value::Null)
            .await
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[tokio::test]
async fn remote_history_is_source_scoped_and_route_changes_preserve_progress() {
    let (_tmp, core, _path) = fixture();
    let first = "http://127.0.0.1:19881";
    let second = "http://127.0.0.1:19882";
    let id = "kikoeru:root-1:100";
    let work = json!({"id":id,"sourceType":"kikoeru","title":"Test","language":"ja","workKind":"folder",
        "rootPaths":[first],"progress":0,"metadataJson":{"provider":"kikoeru"},"mediaFiles":[
            {"type":"audio","path":format!("{first}/a"),"url":format!("{first}/a"),"relativePath":"A.mp3","durationMs":100},
            {"type":"audio","path":format!("{first}/b"),"url":format!("{first}/b"),"relativePath":"B.mp3","durationMs":100}
        ],"subtitleFiles":[]});
    upsert_remote(&core.db.lock().unwrap(), first, "NAS", false).unwrap();
    let mut bad = work.clone();
    bad["mediaFiles"][0]["path"] = json!("file:///etc/hosts");
    assert!(dispatch(
        &core,
        "playback:rememberWork",
        json!({"rootId":1,"work":bad})
    )
    .await
    .is_err());
    let queued = json!({"rootId":1, "work":work, "queueOnly":true});
    assert!(invoke(&core, "playback:rememberWork", queued.clone()).await["lastPlayedAt"].is_null());
    let recent = json!({"recentOnly":true});
    assert_eq!(invoke(&core, "library:listWorks", recent).await, json!([]));
    let restored = invoke(&core, "library:listWorks", json!({"queueWorkIds":[id]})).await;
    assert_eq!(restored[0]["mediaFiles"].as_array().unwrap().len(), 2);
    let started = invoke(
        &core,
        "playback:rememberWork",
        json!({"rootId":1,"work":work}),
    )
    .await;
    assert!(started["lastPlayedAt"].is_string());
    let requeued = invoke(&core, "playback:rememberWork", queued).await;
    assert_eq!(requeued["lastPlayedAt"], started["lastPlayedAt"]);
    let save = json!({"workId":id,"filePath":format!("{first}/a"),"relativePath":"A.mp3","positionMs":50,"durationMs":100});
    assert_eq!(
        invoke(&core, "playback:saveState", save.clone()).await["progress"],
        0.25
    );
    update_remote(&core.db.lock().unwrap(), 1, second).unwrap();
    assert_eq!(
        invoke(&core, "playback:getState", json!(format!("{second}/a"))).await["positionMs"],
        50
    );
    assert_eq!(
        invoke(&core, "playback:saveState", save).await["progress"],
        0.25
    );
    let manifest = invoke(&core, "library:workFiles", json!(id)).await;
    assert_eq!(manifest["mediaFiles"][0]["path"], format!("{second}/a"));
    let db = core.db.lock().unwrap();
    let switched = upsert_remote(&db, first, "Other", false).unwrap();
    assert_ne!(switched["id"], 1);
    assert_eq!(roots::by_id(&db, 1).unwrap()["status"], "removed");
    let restored = upsert_remote(&db, second, "NAS", false).unwrap();
    assert_eq!(restored["id"], 1);
    assert_eq!(restored["workCount"], 1);
}

#[test]
fn remote_replay_updates_history_without_reindexing_unchanged_files() {
    let (_tmp, core, _) = fixture();
    let db = core.db.lock().unwrap();
    let base = "https://example.org";
    upsert_remote(&db, base, "site", false).unwrap();
    let work = "kikoeru:root-1:42";
    let path = format!("{base}/a.mp3");
    let mut input = json!({"rootId":1,"queueOnly":true,"work":{
        "id":work,"sourceType":"kikoeru","language":"ja","workKind":"folder",
        "progress":0,"metadataJson":{"provider":"kikoeru"},
        "mediaFiles":[{"type":"audio","path":path,"url":path,"relativePath":"A.mp3"},
                      {"type":"image","path":format!("{base}/b"),"url":format!("{base}/b"),"relativePath":"B.jpg"}],
        "subtitleFiles":[{"path":format!("{base}/c"),"url":format!("{base}/c"),"relativePath":"C.lrc"}]
    }});
    let remember =
        |input: &Value| playback::request(&core, &db, "playback:rememberWork", input).unwrap();
    assert!(remember(&input)["lastPlayedAt"].is_null());
    playback::request(
        &core,
        &db,
        "playback:saveState",
        &json!({"workId":work,"filePath":path,"relativePath":"A.mp3","positionMs":50,"durationMs":100}),
    )
    .unwrap();
    db.execute("UPDATE works SET last_played_at='old'", [])
        .unwrap();
    input["queueOnly"] = json!(false);
    input["work"]["title"] = json!("Updated");
    let before = db.total_changes();
    let started = remember(&input);
    assert_eq!(db.total_changes() - before, 1);
    assert_ne!(started["lastPlayedAt"], "old");
    let cards = files::recent(&core, &db).unwrap();
    assert_eq!(cards[0]["title"], "Updated");
    assert_eq!(cards[0]["progress"], 0.5);
    assert_eq!(cards[0]["lastPlayedRelativePath"], "A.mp3");
    assert_eq!(
        files::detail(&core, &db, work).unwrap()["mediaFiles"][0]["durationMs"],
        100
    );

    input["queueOnly"] = json!(true);
    input["work"]["mediaFiles"][0]["streamUrl"] = json!(format!("{base}/a?signature=2"));
    assert_eq!(remember(&input)["lastPlayedAt"], started["lastPlayedAt"]);
    let changed = files::detail(&core, &db, work).unwrap();
    assert_eq!(
        changed["mediaFiles"][0]["streamUrl"],
        format!("{base}/a?signature=2")
    );
    input["work"]["subtitleFiles"] = json!([]);
    remember(&input);
    assert_eq!(
        files::detail(&core, &db, work).unwrap()["subtitleFiles"],
        json!([])
    );
}

#[test]
fn signed_stream_rotation_carries_progress_only_for_the_same_track() {
    let (_tmp, core, _) = fixture();
    let db = core.db.lock().unwrap();
    let base = "https://example.org";
    upsert_remote(&db, base, "site", false).unwrap();
    let work = "kikoeru:root-1:42";
    let key = "kikoeru:root-1:media:xyz";
    let original = "https://example.org/api/media/stream/a?version=1";
    let item = json!({"id":work,"sourceType":"kikoeru","title":"Test","language":"ja","workKind":"folder",
        "rootPaths":[base],"progress":0,"metadataJson":{"provider":"kikoeru"},"mediaFiles":[
            {"id":key,"type":"audio","path":original,"url":original,"relativePath":"a.mp3","durationMs":300}
        ],"subtitleFiles":[]});
    playback::request(
        &core,
        &db,
        "playback:rememberWork",
        &json!({"rootId":1,"work":item}),
    )
    .unwrap();
    playback::request(
        &core,
        &db,
        "playback:saveState",
        &json!({"workId":work,"filePath":original,
        "relativePath":"a.mp3","positionMs":99,"durationMs":300}),
    )
    .unwrap();
    let change = |media: &str, to: &str| {
        let tx = db.unchecked_transaction().unwrap();
        refresh_track_links(
            &tx,
            work,
            &[json!({"id":media,"type":"audio","relativePath":"a.mp3","path":to})],
        )
        .unwrap();
        tx.commit().unwrap();
    };
    let first = "https://example.org/api/media/stream/a?version=2";
    let second = "https://example.org/api/media/stream/a?version=3";
    let read =
        |path: &str| playback::request(&core, &db, "playback:getState", &json!(path)).unwrap();
    change(key, first);
    assert_eq!(read(first)["positionMs"], 99);
    change("kikoeru:root-1:media:another", second);
    assert!(read(second).is_null());
    db.execute(
        "INSERT INTO playback_positions VALUES(?,155,300,'zzz')",
        [second],
    )
    .unwrap();
    change(key, second);
    assert_eq!(read(second)["positionMs"], 155);
    assert_eq!(
        files::detail(&core, &db, work).unwrap()["mediaFiles"][0]["path"],
        second
    );
    assert!(read(first).is_null());

    let tx = db.unchecked_transaction().unwrap();
    refresh_track_links(
        &tx,
        work,
        &[
            json!({"id":key,"type":"audio","path":second,"relativePath":"a.mp3"}),
            json!({"id":key,"type":"audio","path":first,"relativePath":"other/a.mp3"}),
        ],
    )
    .unwrap();
    tx.commit().unwrap();
    assert!(read(first).is_null());
    assert_eq!(read(second)["positionMs"], 155);

    // A matching filename alone cannot identify a track.
    db.execute(
        "UPDATE media_files SET remote_id=NULL WHERE remote_id=?",
        [key],
    )
    .unwrap();
    change(key, first);
    assert!(read(first).is_null());
    assert_eq!(read(second)["positionMs"], 155);
}

#[tokio::test]
async fn asmr_favorites_keep_cross_mirror_key_and_rebind_snapshot() {
    let (_tmp, core, _path) = fixture();
    let first = "https://api.asmr.one";
    let second = "https://api.asmr-200.com";
    upsert_remote(&core.db.lock().unwrap(), first, "ASMR", true).unwrap();
    invoke(&core,"favorite:set",json!({"id":"asmr.one:164","liked":true,
        "remote":{"id":"kikoeru:root-1:164","rootPaths":[first],"coverPath":format!("{first}/cover")}})).await;
    let changed = upsert_remote(&core.db.lock().unwrap(), second, "ASMR", true).unwrap();
    assert_eq!(changed["id"], 1);
    let entries = invoke(&core, "favorite:list", Value::Null).await;
    assert_eq!(entries[0]["id"], "asmr.one:164");
    assert_eq!(entries[0]["remote"]["coverPath"], format!("{second}/cover"));
}

#[cfg(unix)]
#[tokio::test]
async fn nested_symlinks_are_skipped_and_file_replacement_is_detected() {
    let (tmp, core, path) = fixture();
    let outside = tmp.path().join("other.mp3");
    fs::write(&outside, b"not in library").unwrap();
    fs::write(path.join("inside.mp3"), b"music").unwrap();
    std::os::unix::fs::symlink(&outside, path.join("link.mp3")).unwrap();
    let result = scan(&core, &path, 0).await;
    assert_eq!(result["works"][0]["audioCount"], 1);
    let indexed = Path::new(result["rootPath"].as_str().unwrap()).join("inside.mp3");
    assert!(is_bound_path(&indexed));
    fs::rename(&indexed, path.join("old.mp3")).unwrap();
    std::os::unix::fs::symlink(&outside, &indexed).unwrap();
    assert!(!is_bound_path(&indexed));
}

#[tokio::test]
async fn catalog_to_gateway_to_history_uses_durable_addresses_after_restart() {
    use axum::{routing::get, Json, Router};
    let service=Router::new()
        .route("/api/health", get(async ||"ok"))
        .route("/api/works",get(async ||Json(json!({"works":[
            {"id":100,"title":"Test","circle":{"name":"Studio"},"vas":[{"name":"Actor"}],
             "tags":[{"name":"Tag"}],"memo":{"duration":{"01.mp3":15}}}
        ]}))))
        .route("/api/tracks/100",get(async ||Json(json!([
            {"type":"audio","title":"01.mp3","hash":"a","duration":15,"mediaStreamUrl":"/api/a"},
            {"type":"image","title":"cover.jpg","hash":"c","mediaDownloadUrl":"/api/c"},
            {"type":"text","title":"01.lrc","hash":"s","mediaDownloadUrl":"/api/s"}
        ]))));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, service).await.unwrap() });
    let (tmp, core, _) = fixture();
    core.start_media().await.unwrap();
    let root = upsert_remote(&core.db.lock().unwrap(), &url, "NAS", false).unwrap();
    let params = json!({"rootId":root["id"],"pageSize":50,"page":1,"sort":"release","order":"desc","subtitle":"all"});
    let catalog = core.dispatch("kikoeru:listWorks", params).await.unwrap();
    let mut work = catalog["items"][0].clone();
    assert_eq!(work["metadataJson"]["voiceActors"], json!(["Actor"]));
    let id = work["id"].clone();
    core.dispatch("favorite:set", json!({"id":id,"remote":work,"liked":true}))
        .await
        .unwrap();
    let manifest = core
        .dispatch(
            "kikoeru:getTracks",
            json!({"workId":"100","rootId":root["id"]}),
        )
        .await
        .unwrap();
    for (k, v) in manifest.as_object().unwrap() {
        work[k] = v.clone();
    }
    core.dispatch(
        "playback:rememberWork",
        json!({"rootId":root["id"],"work":work}),
    )
    .await
    .unwrap();
    let audio = &work["mediaFiles"][0];
    core.dispatch(
        "playback:saveState",
        json!({"workId":id,"filePath":audio["path"],
        "relativePath":audio["relativePath"],"positionMs":6000,"durationMs":15000}),
    )
    .await
    .unwrap();
    drop(core);
    let core = Core::open(tmp.path().join("state")).unwrap();
    core.start_media().await.unwrap();
    let restored = core
        .dispatch("library:listWorks", Value::Null)
        .await
        .unwrap();
    let favorites = core.dispatch("favorite:list", Value::Null).await.unwrap();
    assert_eq!(restored[0]["progress"], 0.4);
    assert_eq!(restored[0]["lastPlayedRelativePath"], "01.mp3");
    assert_eq!(restored[0]["metadataJson"]["genres"], json!(["Tag"]));
    assert_eq!(
        restored[0]["coverPath"],
        favorites[0]["remote"]["coverPath"]
    );
    assert_eq!(
        core.durable_url(restored[0]["coverPath"].as_str().unwrap()),
        Some(format!("{url}/api/cover/100"))
    );
    let files = core.dispatch("library:workFiles", id).await.unwrap();
    assert_eq!(
        files["mediaFiles"][0]["matchedSubtitle"],
        files["subtitleFiles"][0]
    );
    assert_eq!(
        core.durable_url(files["mediaFiles"][1]["url"].as_str().unwrap()),
        Some(format!("{url}/api/c"))
    );
    server.abort();
}

#[tokio::test]
async fn stable_scans_avoid_media_rewrites_and_build_one_gets_search_on_demand() {
    let (_tmp, core, path) = fixture();
    fs::write(path.join("Voice 01 Ü_%.mp3"), b"audio").unwrap();
    let first = scan(&core, &path, 0).await;
    let id = &first["works"][0]["id"];
    {
        let db = core.db.lock().unwrap();
        db.execute_batch(
            "CREATE TRIGGER forbid_clear BEFORE DELETE ON media_files
               BEGIN SELECT RAISE(ABORT, 'unexpected rewrite'); END;",
        )
        .unwrap();
    }
    assert_eq!(scan(&core, &path, 0).await, first);
    {
        let db = core.db.lock().unwrap();
        db.execute_batch("DROP TRIGGER forbid_clear; DROP TABLE file_search;")
            .unwrap();
        init(&db).unwrap();
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM file_search", [], |r| r
                .get::<_, u32>(0))
                .unwrap(),
            0
        );
    }
    let search = || invoke(&core, "library:searchMedia", json!("01 ü_%"));
    assert_eq!(search().await, json!([id]));
    fs::rename(path.join("Voice 01 Ü_%.mp3"), path.join("new.mp3")).unwrap();
    scan(&core, &path, 0).await;
    assert_eq!(search().await, json!([]));
    assert_eq!(
        invoke(&core, "library:searchMedia", json!("NEW")).await,
        json!([id])
    );
    invoke(&core, "library:clearRootIndex", json!({"rootId":1})).await;
    assert_eq!(
        invoke(&core, "library:searchMedia", json!("new")).await,
        json!([])
    );
    assert_eq!(
        core.db
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM file_search", [], |r| r
                .get::<_, u32>(0))
            .unwrap(),
        0
    );
}

#[test]
fn subtitle_index_priorities_and_duplicate_tracks_are_deterministic() {
    let files = [
        "Else/Track03.mp3.lrc",
        "Else/Chapter.lrc",
        "CD1/01.srt",
        "CD1/01.zh.srt",
        "CD1/01.en.srt",
        "CD1/01.zh.vtt",
        "CD1/02 Finale.ass",
        "CD1/Chapter 1.lrc",
    ]
    .into_iter()
    .map(|s| json!({"relativePath":s}))
    .collect::<Vec<_>>();
    let idx = SubtitleIndex::new(&files);
    assert_eq!(idx.find("CD1\\01.zh.mp3"), Some(&files[3]));
    assert_eq!(idx.find("CD1/Track 01.wav"), Some(&files[2]));
    assert_eq!(idx.find("CD1/Track02.wav"), Some(&files[6]));
    assert_eq!(idx.find("CD1/Chapter.flac"), Some(&files[7]));
    assert_eq!(idx.find("CD2/Chapter.flac"), Some(&files[1]));
    assert_eq!(idx.find("CD2/track 01.mp3"), None);
    let large = (0..10_000)
        .map(|i| json!({"relativePath":format!("Disc/{i}.srt")}))
        .collect::<Vec<_>>();
    let idx = SubtitleIndex::new(&large);
    for i in (0..10_000).rev() {
        assert_eq!(idx.find(&format!("Disc/{i}.mp3")), Some(&large[i]))
    }
}

#[tokio::test]
async fn batch_collection_add_is_idempotent_and_rolls_back_write_failures() {
    let (_tmp, core, _dir) = fixture();
    let list = invoke(&core, "collection:create", json!({"name":"通勤"})).await;
    let batch = json!({"collectionId":list["id"],"workIds":["a","b","b"," ",null]});
    assert_eq!(
        invoke(&core, "collection:addWorks", batch.clone()).await,
        json!({"added":2,"existing":1,"failed":2})
    );
    assert_eq!(
        invoke(&core, "collection:addWorks", batch).await,
        json!({"added":0,"existing":3,"failed":2})
    );
    core.db
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER deny_insert BEFORE INSERT ON collection_items
        WHEN new.work_stable_id='fail' BEGIN SELECT RAISE(ABORT,'denied');END;",
        )
        .unwrap();
    assert!(core
        .dispatch(
            "collection:addWorks",
            json!({"collectionId":list["id"],"workIds":["third","fail"]})
        )
        .await
        .is_err());
    assert_eq!(
        invoke(&core, "collection:list", Value::Null).await[0]["workIds"],
        json!(["a", "b"])
    );
    assert!(core
        .dispatch(
            "collection:addWorks",
            json!({"collectionId":99,"workIds":["third"]})
        )
        .await
        .is_err());
}
