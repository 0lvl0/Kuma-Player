use super::*;

#[tokio::test]
async fn same_rj_edits_stay_scoped_to_the_root_and_relative_folder() {
    let (tmp, core, first) = fixture();
    let second = tmp.path().join("second");
    // A short code exercises RJ extraction without scheduling an online lookup.
    for dir in [
        first.join("RJ01"),
        first.join("RJ01-alt"),
        second.join("RJ01"),
    ] {
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("track.mp3"), b"audio").unwrap();
    }
    scan(&core, &first, 1).await;
    scan(&core, &second, 1).await;
    let target = "local:root-1:folder:RJ01";
    invoke(
        &core,
        "library:updateWork",
        json!({"stableId":target,"title":"自定义标题","tags":["试听"]}),
    )
    .await;
    fs::write(first.join("RJ01/extra.mp3"), b"extra").unwrap();
    scan(&core, &first, 1).await;
    let cards = invoke(&core, "library:listWorks", Value::Null).await;
    let cards = cards.as_array().unwrap();
    assert_eq!(cards.len(), 3);
    for (id, title) in [
        (target, "自定义标题"),
        ("local:root-1:folder:RJ01-alt", "RJ01-alt"),
        ("local:root-2:folder:RJ01", "RJ01"),
    ] {
        let card = cards.iter().find(|card| card["id"] == id).unwrap();
        assert_eq!(card["rjCode"], "RJ01");
        assert_eq!(card["title"], title);
        if id == target {
            assert_eq!(card["metadataJson"]["genres"], json!(["试听"]));
            assert_eq!(card["audioCount"], 2);
        } else {
            assert!(card["metadataJson"].is_null());
            assert_eq!(card["audioCount"], 1);
        }
    }
}

#[tokio::test]
async fn rescan_resumes_the_latest_started_track_still_in_the_manifest() {
    let (tmp, core, root) = fixture();
    let album = root.join("album");
    fs::create_dir_all(&album).unwrap();
    for name in ["01.wav", "02.wav", "03.wav", "02.lrc"] {
        fs::write(album.join(name), b"test").unwrap();
    }
    let id = scan(&core, &root, 1).await["works"][0]["id"].clone();
    let files = invoke(&core, "library:workFiles", id.clone()).await;
    let tracks = &files["mediaFiles"];
    assert_eq!(tracks[1]["matchedSubtitle"]["relativePath"], "02.lrc");
    for (index, position) in [(0, 1000), (0, 6000), (1, 500), (2, 0)] {
        invoke(
            &core,
            "playback:saveState",
            json!({"filePath":tracks[index]["path"],"positionMs":position,"durationMs":9000}),
        )
        .await;
    }
    drop(core);
    let core = Core::open(tmp.path().join("state")).unwrap();
    let saved = invoke(&core, "playback:getState", tracks[0]["path"].clone()).await;
    assert_eq!(saved["positionMs"], 6000);
    assert_eq!(saved["durationMs"], 9000);
    assert!(saved["updatedAt"].is_string());
    let cards = invoke(&core, "library:listWorks", Value::Null).await;
    assert_eq!(cards[0]["lastPlayedRelativePath"], "02.wav");

    fs::remove_file(album.join("02.wav")).unwrap();
    fs::remove_file(album.join("02.lrc")).unwrap();
    let card = &scan(&core, &root, 1).await["works"][0];
    assert_eq!(card["lastPlayedRelativePath"], "01.wav");
    assert_eq!(card["hasSubtitles"], false);
    let files = invoke(&core, "library:workFiles", id).await;
    assert_eq!(files["mediaFiles"].as_array().unwrap().len(), 2);
    assert_eq!(files["subtitleFiles"], json!([]));
}

#[tokio::test]
async fn favorites_keep_their_order_and_are_independent_of_custom_lists() {
    let (tmp, core, root) = fixture();
    fs::write(root.join("album.wav"), b"audio").unwrap();
    let work = scan(&core, &root, 1).await["works"][0]["id"].clone();
    let add = |name: &str| json!({"newName":name,"workId":work});
    let first = invoke(&core, "collection:addWork", add("我喜欢的")).await;
    let second = invoke(&core, "collection:addWork", add("睡前听")).await;
    let other = json!("voice-comic:1");
    for id in [&work, &other, &work] {
        invoke(&core, "favorite:set", json!({"id":id,"liked":true})).await;
    }
    drop(core);
    let core = Core::open(tmp.path().join("state")).unwrap();
    assert_eq!(
        invoke(&core, "favorite:list", Value::Null).await,
        json!([{"id":other,"remote":null},{"id":work,"remote":null}])
    );
    invoke(&core, "favorite:set", json!({"id":work,"liked":false})).await;
    invoke(
        &core,
        "collection:removeWork",
        json!({"collectionId":second["collectionId"],"workId":work}),
    )
    .await;
    let id = &first["collectionId"];
    let rename = json!({"collectionId":id,"name":"私藏合集"});
    invoke(&core, "collection:rename", rename.clone()).await;
    assert_eq!(
        invoke(&core, "collection:list", Value::Null).await,
        json!([
            {"id":id,"name":"私藏合集","workIds":[work]},
            {"id":second["collectionId"],"name":"睡前听","workIds":[]}
        ])
    );
    let delete = json!({"collectionId":id});
    invoke(&core, "collection:delete", delete.clone()).await;
    assert!(dispatch(&core, "collection:delete", delete).await.is_err());
    assert!(dispatch(&core, "collection:rename", rename).await.is_err());
    assert_eq!(
        invoke(&core, "favorite:list", Value::Null).await,
        json!([{"id":other,"remote":null}])
    );
    assert_eq!(
        invoke(&core, "library:listWorks", Value::Null).await[0]["id"],
        work
    );
}

#[test]
fn late_remote_save_follows_the_current_route_and_survives_switching_back() {
    let (_tmp, core, _root) = fixture();
    let db = core.db.lock().unwrap();
    let old = "https://original.test";
    let new = "https://current.test";
    let original = format!("{old}/track.mp3");
    let current = format!("{new}/track.mp3");
    upsert_remote(&db, old, "NAS", false).unwrap();
    let id = "kikoeru:root-1:42";
    let work = json!({"rootId":1,"work":{
        "id":id,"sourceType":"kikoeru","language":"ja","workKind":"folder",
        "progress":0,"metadataJson":{"provider":"kikoeru"},"subtitleFiles":[],
        "mediaFiles":[{"type":"audio","path":original,"url":original,"relativePath":"track.mp3"}]
    }});
    playback::request(&core, &db, "playback:rememberWork", &work).unwrap();
    let save = |position: u64, relative: Option<&str>| {
        let mut input =
            json!({"workId":id,"filePath":original,"positionMs":position,"durationMs":100});
        if let Some(path) = relative {
            input["relativePath"] = json!(path);
        }
        playback::request(&core, &db, "playback:saveState", &input).unwrap()
    };
    let get =
        |path: &str| playback::request(&core, &db, "playback:getState", &json!(path)).unwrap();
    assert_eq!(save(25, Some("track.mp3"))["progress"], 0.25);
    update_remote(&db, 1, new).unwrap();
    assert_eq!(save(75, Some("track.mp3"))["progress"], 0.75);
    for relative in [None, Some("missing.mp3")] {
        assert_eq!(save(90, relative)["ok"], false);
    }
    assert!(get(&original).is_null());
    assert_eq!(get(&current)["positionMs"], 75);
    update_remote(&db, 1, old).unwrap();
    assert_eq!(get(&original)["positionMs"], 75);
    assert!(get(&current).is_null());
}

#[test]
fn asmr_remember_accepts_mirrors_and_cdn_files_but_rejects_unrelated_sources() {
    let (_tmp, core, _root) = fixture();
    let db = core.db.lock().unwrap();
    let base = "https://api.asmr-200.com";
    let cover = "https://api.asmr-300.com/api/cover/42";
    let audio = "https://raw.kiko-play-niptan.one/track.wav";
    let subtitle = "https://raw.kiko-play-niptan.one/track.srt";
    upsert_remote(&db, base, "ASMR.ONE", true).unwrap();
    let id = "kikoeru:root-1:42";
    let input = json!({"rootId":1,"work":{
        "id":id,"sourceType":"kikoeru","language":"ja","workKind":"folder",
        "progress":0,"metadataJson":{"provider":"kikoeru"},"rootPaths":[base],"coverPath":cover,
        "mediaFiles":[{"type":"audio","id":"kikoeru:root-1:media:a",
            "path":audio,"url":audio,"relativePath":"track.wav"}],
        "subtitleFiles":[{"id":"kikoeru:root-1:subtitle:s",
            "path":subtitle,"url":subtitle,"relativePath":"track.srt"}]
    }});
    let remember = |value: &Value| playback::request(&core, &db, "playback:rememberWork", value);
    assert!(remember(&input).unwrap()["lastPlayedAt"].is_string());
    let cards = files::list(&core, &db).unwrap();
    let manifest = files::detail(&core, &db, id).unwrap();
    assert_eq!(cards[0]["coverPath"], cover);
    assert_eq!(manifest["mediaFiles"][0]["path"], audio);
    assert_eq!(
        manifest["mediaFiles"][0]["matchedSubtitle"]["path"],
        subtitle
    );

    let outside = "https://unrelated.invalid/file";
    for (field, replacement) in [
        ("/rootId", "1"),
        ("/work/id", "kikoeru:root-2:42"),
        ("/work/sourceType", "local"),
        ("/work/mediaFiles/0/id", "kikoeru:root-2:media:a"),
        ("/work/mediaFiles/0/path", outside),
        ("/work/subtitleFiles/0/url", outside),
        ("/work/coverPath", outside),
    ] {
        let mut invalid = input.clone();
        *invalid.pointer_mut(field).unwrap() = json!(replacement);
        assert!(remember(&invalid).is_err(), "{field}");
    }
    assert_eq!(files::list(&core, &db).unwrap(), cards);
    assert_eq!(files::detail(&core, &db, id).unwrap(), manifest);
}
