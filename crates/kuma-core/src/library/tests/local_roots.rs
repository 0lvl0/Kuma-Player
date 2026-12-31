use super::*;

fn root(core: &Core, id: u64) -> Value {
    roots::by_id(&core.db.lock().unwrap(), id).unwrap()
}

#[tokio::test]
async fn clearing_parent_preserves_the_selected_nested_root_and_its_playback() {
    let (_tmp, core, parent) = fixture();
    let child = parent.join("音轨_%");
    fs::create_dir(&child).unwrap();
    fs::write(child.join("track.mp3"), b"music").unwrap();
    let outer = scan(&core, &parent, 1).await;

    // A picker grant normalizes the supplied path before saving the selection.
    let selected = format!("{}/", child.display());
    #[cfg(windows)]
    let selected = selected.replace('\\', "/");
    let inner = scan(&core, Path::new(&selected), 0).await;
    let id = &inner["works"][0]["id"];
    assert_ne!(*id, outer["works"][0]["id"]);
    assert_eq!(inner["rootPath"], json!(scan::canonical(&child).unwrap()));
    let files = invoke(&core, "library:workFiles", id.clone()).await;
    let track = &files["mediaFiles"][0]["path"];
    invoke(
        &core,
        "playback:saveState",
        json!({"filePath":track,"positionMs":1500,"durationMs":5000}),
    )
    .await;

    invoke(&core, "library:clearRootIndex", json!({"rootId":1})).await;
    assert_eq!(root(&core, 1)["status"], "removed");
    assert_eq!(root(&core, 1)["workCount"], 0);
    assert_eq!(core.setting("library.rootPath"), inner["rootPath"]);
    assert_eq!(root(&core, 2)["status"], "available");
    assert_eq!(root(&core, 2)["workCount"], 1);
    let retained = invoke(&core, "library:workFiles", id.clone()).await;
    assert_eq!(retained["mediaFiles"][0]["path"], *track);
    assert_eq!(
        invoke(&core, "playback:getState", track.clone()).await["positionMs"],
        1500
    );
    invoke(&core, "library:clearRootIndex", json!({"rootId":2})).await;
    assert!(core.setting("library.rootPath").is_null());
}

#[tokio::test]
async fn pending_cleanup_and_missing_files_preserve_other_roots_and_resume_on_return() {
    let (tmp, core, path) = fixture();
    let other = tmp.path().join("other");
    fs::create_dir(&other).unwrap();
    // Short RJ codes are pending locally without scheduling a catalog request.
    fs::write(other.join("RJ02.wav"), b"other").unwrap();
    let sibling = scan(&core, &other, 1).await;
    let file = path.join("RJ01.wav");
    fs::write(&file, b"sound").unwrap();
    let first = scan(&core, &path, 1).await;
    let id = &first["works"][0]["id"];
    let track = scan::canonical(&file).unwrap();
    invoke(
        &core,
        "playback:saveState",
        json!({"filePath":track,"positionMs":12500,"durationMs":50000}),
    )
    .await;
    let list = invoke(&core, "collection:create", json!({"name":"在听"})).await;
    invoke(
        &core,
        "collection:addWork",
        json!({"collectionId":list["id"],"workId":id}),
    )
    .await;

    let check_and_restore = || async {
        assert_eq!(core.setting("library.rootPath"), first["rootPath"]);
        assert_eq!(root(&core, 2)["status"], "available");
        assert_eq!(root(&core, 2)["workCount"], 0);
        assert_eq!(
            invoke(&core, "library:listWorks", Value::Null).await,
            sibling["works"]
        );
        let restored = scan(&core, &path, 1).await;
        assert_eq!(restored["works"][0]["id"], *id);
        assert_eq!(restored["works"][0]["progress"], 0.25);
        assert_eq!(
            invoke(&core, "collection:list", Value::Null).await[0]["workIds"],
            json!([id])
        );
    };
    for count in [1, 0] {
        let result = invoke(
            &core,
            "library:clearPendingMetadataWorks",
            json!({"stableIds":[id]}),
        )
        .await;
        assert_eq!(result["removed"], count);
    }
    assert_eq!(fs::read(&file).unwrap(), b"sound");
    check_and_restore().await;

    let moved = tmp.path().join("moved.wav");
    fs::rename(&file, &moved).unwrap();
    assert_eq!(scan(&core, &path, 1).await["works"], json!([]));
    fs::rename(&moved, &file).unwrap();
    check_and_restore().await;
}

#[tokio::test]
async fn replacing_dlsite_only_retires_the_previous_dlsite_root_and_protects_its_index() {
    let (tmp, core, path) = fixture();
    fs::write(path.join("RJ01.wav"), b"sound").unwrap();
    let local = scan(&core, &path, 0).await;
    let mut ids = Vec::new();
    for name in ["old", "new"] {
        let dir = tmp.path().join(name);
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("RJ02.wav"), b"album").unwrap();
        allow_scan(&core, &dir).unwrap();
        let scanned = invoke(
            &core,
            "library:scan",
            json!({"rootPath":dir,"rootType":"dlsite","workDirectoryDepth":2}),
        )
        .await;
        ids.push(scanned["works"][0]["id"].clone());
    }
    assert_eq!(core.setting("library.rootPath"), local["rootPath"]);
    assert_eq!(root(&core, 1)["status"], "available");
    assert_eq!(root(&core, 1)["workDirectoryDepth"], 0);
    assert_eq!(root(&core, 2)["status"], "removed");
    assert_eq!(root(&core, 3)["type"], "dlsite");
    assert_eq!(root(&core, 3)["status"], "available");
    assert_eq!(root(&core, 3)["workDirectoryDepth"], 1);

    let cleared = invoke(
        &core,
        "library:clearPendingMetadataWorks",
        json!({"stableIds":ids}),
    )
    .await;
    assert_eq!(cleared["removed"], 1);
    assert_eq!(root(&core, 2)["workCount"], 1);
    assert_eq!(root(&core, 3)["workCount"], 0);
    assert_eq!(
        invoke(&core, "library:listWorks", Value::Null).await,
        local["works"]
    );
}
