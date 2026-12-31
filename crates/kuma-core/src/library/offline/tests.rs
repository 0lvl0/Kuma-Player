use super::*;

fn add_album(core: &Core, id: &str, path: &str) -> String {
    let (dir, saved) = catalog::prepare(core, id, &CancellationToken::new()).unwrap();
    let db = lock(&core.db).unwrap();
    let temp = tempfile::NamedTempFile::new_in(&dir)
        .unwrap()
        .into_temp_path();
    std::fs::write(&temp, b"1234").unwrap();
    let file = IndexedFile {
        kind: "audio".into(),
        size: 4,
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
    files[0].path.clone()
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
