use super::*;
use std::{collections::BTreeMap, fs};
use tempfile::TempDir;

fn setup() -> (TempDir, Arc<Core>) {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().join("data")).unwrap();
    core.set_setting("voiceComic.enabled", &json!(true))
        .unwrap();
    (temp, core)
}

fn put(path: &Path, relative: &str, data: &str) {
    let file = path.join(relative);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, data).unwrap();
}

// Capture directory names, including empty subfolders, and every file byte.
fn snapshot(base: &Path) -> BTreeMap<PathBuf, Option<Vec<u8>>> {
    let mut out = BTreeMap::new();
    let mut todo = vec![base.to_path_buf()];
    while let Some(dir) = todo.pop() {
        for item in fs::read_dir(dir).unwrap() {
            let path = item.unwrap().path();
            let relative = path.strip_prefix(base).unwrap().to_path_buf();
            if path.is_dir() {
                out.insert(relative, None);
                todo.push(path);
            } else {
                out.insert(relative, Some(fs::read(path).unwrap()));
            }
        }
    }
    out
}

fn video(work: &Value) -> &Value {
    work["mediaFiles"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["type"] == "video")
        .unwrap()
}

#[tokio::test]
async fn combines_numbered_editions_and_keeps_original_folders_byte_for_byte() {
    let (temp, core) = setup();
    let first = temp.path().join("漫画一");
    let second = temp.path().join("漫画二");
    put(&first, "RJ123456 海边 原版/movie.mp4", "movie");
    put(&first, "RJ123456 海边 原版/movie.srt", "subtitle");
    put(
        &first,
        "RJ123456 海边 原版/metadata.json",
        r#"{"tags":["夏天","日常"]}"#,
    );
    put(&first, "无关的文件.txt", "untouched");
    fs::create_dir_all(first.join("空目录")).unwrap();
    put(&second, "RJ123456 海边 汉化/movie.mp4", "translated");
    put(&second, "RJ123456 海边 汉化/cover.png", "image");
    put(
        &second,
        "RJ123456 海边 汉化/metadata.json",
        r#"{"title":"海边的傍晚","circle":"潮汐社","tags":["日常","海洋"]}"#,
    );
    let originals = (snapshot(&first), snapshot(&second));
    let one = add(&core, first.clone()).await.unwrap();
    let rows = list(&core, Value::Null).unwrap();
    let original = video(&rows[0]);
    let roots = add(&core, second.clone()).await.unwrap();
    assert_eq!(roots["workCount"], 1);
    assert_eq!(roots["roots"].as_array().unwrap().len(), 2);
    let both = list(&core, json!({})).unwrap();
    let work = &both[0];
    assert_eq!(work["id"], rows[0]["id"]);
    assert_eq!(work["title"], "海边的傍晚");
    assert_eq!(work["creator"], "潮汐社");
    assert_eq!(work["externalId"], "RJ123456");
    assert_eq!(
        work["metadataJson"]["tags"],
        json!(["夏天", "日常", "海洋"])
    );
    assert!(work["coverPath"].is_string());
    assert!(!both.to_string().contains(temp.path().to_str().unwrap()));
    assert_eq!(work["hasSubtitles"], true);
    let videos: Vec<_> = work["mediaFiles"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|f| f["type"] == "video")
        .collect();
    assert_eq!(videos.len(), 2);
    assert_eq!(videos[0]["id"], original["id"]);
    assert_eq!(videos[0]["path"], original["id"]);
    assert!(videos[0]["matchedSubtitle"].is_object());
    assert!(videos[1]["matchedSubtitle"].is_null());
    assert_ne!(videos[1]["id"], original["id"]);
    assert_eq!(
        work["metadataJson"]["voiceComicEditions"][videos[1]["id"].as_str().unwrap()],
        "translated"
    );
    let next = dispatch(&core, "localRescan", json!({})).await.unwrap();
    assert_eq!(roots, next);
    assert_eq!(list(&core, Value::Null).unwrap(), both);
    assert_eq!(add(&core, first.clone()).await.unwrap(), roots);
    assert_eq!(
        catalog(&core)
            .unwrap()
            .query_row("SELECT count(*) FROM library_roots", [], |r| r
                .get::<_, u64>(0))
            .unwrap(),
        0
    );
    drop(core);
    let reopened = Core::open(temp.path().join("data")).unwrap();
    let revived = list(&reopened, Value::Null).unwrap();
    assert_eq!(video(&revived[0])["id"], original["id"]);
    let second_id = &roots["roots"][1]["id"];
    assert_eq!(
        dispatch(&reopened, "localRemove", json!({"rootId":second_id}))
            .await
            .unwrap(),
        one
    );
    let reduced = list(&reopened, Value::Null).unwrap();
    assert_eq!(reduced[0]["videoCount"], 1);
    assert!(reduced[0]["coverPath"].is_null());
    assert_eq!(video(&reduced[0])["id"], original["id"]);
    dispatch(
        &reopened,
        "localRemove",
        json!({"rootId":one["roots"][0]["id"]}),
    )
    .await
    .unwrap();
    assert!(list(&reopened, Value::Null)
        .unwrap()
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!((snapshot(&first), snapshot(&second)), originals);
}

#[tokio::test]
async fn rescan_retains_unreachable_and_empty_sources_and_replaces_changed_grants() {
    let (temp, core) = setup();
    let folder = temp.path().join("漫画");
    let detached = temp.path().join("离线");
    put(&folder, "RJ123456/movie.mp4", "old");
    let root = add(&core, folder.clone()).await.unwrap();
    let input = json!({"rootId":root["roots"][0]["id"]});
    let old = list(&core, Value::Null).unwrap();
    fs::rename(&folder, &detached).unwrap();
    assert!(dispatch(&core, "localRescan", input.clone()).await.is_err());
    fs::create_dir_all(&folder).unwrap();
    assert!(dispatch(&core, "localRescan", input.clone()).await.is_err());
    assert_eq!(list(&core, Value::Null).unwrap(), old);
    fs::remove_dir(&folder).unwrap();
    fs::rename(&detached, &folder).unwrap();
    put(&folder, "RJ123456/movie.mp4", "different bytes");
    put(&folder, "BJ234567/movie.mp4", "new");
    catalog(&core)
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER fail_save BEFORE INSERT ON local_comic_files BEGIN
         SELECT RAISE(ABORT,'rollback'); END;",
        )
        .unwrap();
    assert!(dispatch(&core, "localRescan", input.clone()).await.is_err());
    assert_eq!(list(&core, Value::Null).unwrap(), old);
    catalog(&core)
        .unwrap()
        .execute_batch("DROP TRIGGER fail_save;")
        .unwrap();
    dispatch(&core, "localRescan", input.clone()).await.unwrap();
    let next = list(&core, Value::Null).unwrap();
    assert_eq!(next.as_array().unwrap().len(), 2);
    assert_eq!(video(&old[0])["id"], video(&next[1])["id"]);
    assert_ne!(video(&old[0])["url"], video(&next[1])["url"]);
    fs::remove_file(folder.join("RJ123456/movie.mp4")).unwrap();
    dispatch(&core, "localRescan", input).await.unwrap();
    let last = list(&core, Value::Null).unwrap();
    assert_eq!(last.as_array().unwrap().len(), 1);
    assert_eq!(last[0]["externalId"], "BJ234567");
}

#[tokio::test]
async fn paging_uses_unique_ids_and_only_saved_roots_can_be_rescanned() {
    let (temp, core) = setup();
    let path = temp.path().join("漫画");
    for n in 100000..100014 {
        put(&path, &format!("RJ{n}/movie.mp4"), "data");
    }
    assert!(dispatch(&core, "localRescan", json!({"path":path}))
        .await
        .is_err());
    let saved = add(&core, path.clone()).await.unwrap();
    assert_eq!(saved["workCount"], 14);
    assert!(add(&core, path.join("RJ100000")).await.is_err());
    let page = |cursor: Value| {
        list(
            &core,
            json!({"mode":"page","cursor":cursor,"sourceId":"local","limit":12}),
        )
        .unwrap()
    };
    let first = page(Value::Null);
    assert_eq!(first["totalCount"], 14);
    assert_eq!(first["items"].as_array().unwrap().len(), 12);
    let rest = page(first["nextCursor"].clone());
    assert_eq!(rest["items"].as_array().unwrap().len(), 2);
    assert!(rest["nextCursor"].is_null());
    let index = list(&core, json!({"mode":"index"})).unwrap();
    assert_eq!(index.as_array().unwrap().len(), 14);
    assert!(index[0]["mediaFiles"][0]["url"].is_null());
    let selection = list(
        &core,
        json!({"mode":"selection","ids":[index[13]["id"],index[0]["id"]]}),
    )
    .unwrap();
    assert_eq!(selection[0], rest["items"][1]);
    assert_eq!(selection[1], first["items"][0]);
    assert!(list(&core, json!({"mode":"index","sourceId":"nas"})).is_err());
    assert!(dispatch(&core, "localRemove", json!({"rootId":0}))
        .await
        .is_err());
    assert!(dispatch(&core, "localRemove", json!({})).await.is_err());
    #[cfg(unix)]
    {
        let link = temp.path().join("链接");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert!(add(&core, link.join("")).await.is_err());
        assert!(add(&core, link).await.is_err());
    }
}

#[tokio::test]
async fn mobile_rebinds_only_app_owned_copies_and_does_not_touch_the_selected_source() {
    let (temp, core) = setup();
    let selected = temp.path().join("手机原目录");
    put(&selected, "RJ123456.mp4", "movie");
    let original = snapshot(&selected);
    let data = library::canonical(&core.data_dir).unwrap();
    let storage = data.join("comic-imports");
    let folder = storage.join("1234567890abcdef1234567890abcdef/手机原目录");
    let again = storage.join("abcdef1234567890abcdef1234567890/手机原目录");
    for path in [&folder, &again] {
        put(path, "RJ123456.mp4", "movie");
    }
    let added = scan_root(&core, &folder, true).unwrap();
    assert_eq!(added["roots"][0]["imported"], true);
    assert_eq!(added["roots"][0]["path"], "");
    assert!(scan_root(&core, &again, true).is_err());
    let before = list(&core, Value::Null).unwrap();
    assert!(imports::remove(&core, &selected).is_err());
    #[cfg(unix)]
    {
        let swapped = storage.join("99999999999999999999999999999999");
        fs::create_dir(&swapped).unwrap();
        std::os::unix::fs::symlink(&selected, swapped.join("手机原目录")).unwrap();
        assert!(imports::remove(&core, &swapped.join("手机原目录")).is_err());
    }
    drop(core);
    let moved = data.parent().unwrap().join("updated-container");
    fs::rename(&data, &moved).unwrap();
    let core = Core::open(moved.clone()).unwrap();
    imports::restore(&core).unwrap();
    dispatch(&core, "localRescan", json!({})).await.unwrap();
    let after = list(&core, Value::Null).unwrap();
    assert_eq!(video(&before[0])["id"], video(&after[0])["id"]);
    let relocated = moved.join(folder.strip_prefix(&data).unwrap());
    assert!(relocated.is_dir());
    dispatch(
        &core,
        "localRemove",
        json!({"rootId":added["roots"][0]["id"]}),
    )
    .await
    .unwrap();
    assert!(!relocated.exists());
    assert!(moved.join(again.strip_prefix(&data).unwrap()).is_dir());
    assert_eq!(snapshot(&selected), original);
}
