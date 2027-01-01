use super::*;
use std::{
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

const CODE_A: &str = "BJ000001";
const CODE_B: &str = "VJ000000002";

fn open() -> (tempfile::TempDir, Arc<Core>) {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().join("state")).unwrap();
    core.set_setting("voiceComic.enabled", &json!(true))
        .unwrap();
    (temp, core)
}

fn add(core: &Core, root: u64, code: &str, local_cover: bool) {
    let db = catalog(core).unwrap();
    db.execute(
        "INSERT OR IGNORE INTO local_comic_roots(id,path) VALUES(?,?)",
        params![root, format!("/private/example-{root}")],
    )
    .unwrap();
    db.execute(
        "INSERT INTO local_comic_works
        (root_id,work_id,code,title,title_from_metadata,tags_json,cover,added_at)
        VALUES (?1,?2,?2,'本地标题',1,'[]',?3,'')",
        params![root, code, local_cover.then_some("cover.png")],
    )
    .unwrap();
}

fn sample(code: &str) -> Vec<u8> {
    json!([{"product_id":code,"workno":code,"work_name":"官方名","maker_name":"社团",
        "genres":[{"name":"示例"},{"name":"示例"}],"image_main":{"url":"//img.dlsite.jp/cover.png"}}])
        .to_string().into_bytes()
}

fn cover() -> Vec<u8> {
    let mut data = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(2, 3)
        .write_to(&mut data, image::ImageFormat::Png)
        .unwrap();
    data.into_inner()
}

#[test]
fn reject_anonymous_or_conflicting_metadata_and_untrusted_images() {
    for item in [
        json!({"work_name":"无编号"}),
        json!({"work_name":"混淆","workno":CODE_A,"product_id":CODE_B}),
        json!({"work_name":CODE_A,"product_id":CODE_A}),
    ] {
        assert!(product(json!([item]).to_string().as_bytes(), CODE_A).is_none());
    }
    let bytes = json!([{"workno":CODE_A,"work_name":"示例","image_main":"https://img.dlsite.jp.invalid/a.jpg"}]);
    assert!(product(bytes.to_string().as_bytes(), CODE_A).unwrap()["coverImageUrl"].is_null());
}

#[tokio::test]
async fn merge_only_at_read_time_and_keep_cached_art_offline() {
    let (temp, core) = open();
    add(&core, 1, CODE_A, false);
    add(&core, 2, CODE_A, false);
    add(&core, 2, CODE_B, true);
    add(&core, 1, "RJ000001&unexpected=1", false);
    let calls = AtomicUsize::new(0);
    let result = batch(&core, |url, _, _| {
        calls.fetch_add(1, Ordering::Relaxed);
        async move {
            Some(match url.as_str() {
                "https://www.dlsite.com/maniax/api/=/product.json?workno=BJ000001" => {
                    sample(CODE_A)
                }
                "https://www.dlsite.com/maniax/api/=/product.json?workno=VJ000000002" => {
                    sample(CODE_B)
                }
                "https://img.dlsite.jp/cover.png" => cover(),
                other => panic!("unexpected request: {other}"),
            })
        }
    })
    .await
    .unwrap();
    assert_eq!(calls.load(Ordering::Relaxed), 3);
    assert_eq!(result, json!({"updated":2,"more":false}));
    drop(core);
    let core = Core::open(temp.path().join("state")).unwrap();
    assert!(pending(&core).unwrap().is_empty());
    core.set_setting("voiceComic.localOnlineMetadata", &json!(false))
        .unwrap();

    let mut works = [
        json!({"title":"本地标题","externalId":CODE_A,"metadataJson":{"localTitleFromMetadata":true,"tags":[]}}),
        json!({"title":"文件名","externalId":CODE_B,"creator":"作者","coverPath":"my-cover",
            "metadataJson":{"tags":["自选"],"circle":"作者"}}),
    ];
    let db = catalog(&core).unwrap();
    apply(&core, &db, &mut works).unwrap();
    assert_eq!(works[0]["title"], "官方名");
    assert_eq!(works[0]["metadataJson"]["localTitle"], "本地标题");
    assert_eq!(works[0]["creator"], "社团");
    assert_eq!(works[0]["metadataJson"]["tags"], json!(["示例"]));
    assert!(works[0]["coverPath"].is_string());
    assert!(!works[0].to_string().contains("dlsite.jp"));
    assert!(temp
        .path()
        .join("state/covers/comic-BJ000001.jpg")
        .is_file());
    assert_eq!(works[1]["title"], "官方名");
    assert_eq!(works[1]["creator"], "作者");
    assert_eq!(works[1]["coverPath"], "my-cover");
    assert_eq!(works[1]["metadataJson"]["tags"], json!(["自选"]));
    assert_eq!(
        db.query_row("SELECT title FROM local_comic_works LIMIT 1", [], |r| {
            r.get::<_, String>(0)
        })
        .unwrap(),
        "本地标题"
    );
}

#[tokio::test]
async fn bounded_batches_back_off_without_looping_or_losing_data() {
    let (_temp, core) = open();
    for i in 0..BATCH + 2 {
        add(&core, 1, &format!("RJ{i:06}"), true);
    }
    let count = &AtomicUsize::new(0);
    let active = &AtomicUsize::new(0);
    let result = batch(&core, |url, _, _| async move {
        count.fetch_add(1, Ordering::Relaxed);
        assert!(active.fetch_add(1, Ordering::Relaxed) < CONCURRENT);
        tokio::task::yield_now().await;
        active.fetch_sub(1, Ordering::Relaxed);
        Some(sample(url.rsplit_once('=').unwrap().1))
    })
    .await
    .unwrap();
    assert_eq!(result, json!({"updated":BATCH,"more":true}));
    assert_eq!(count.load(Ordering::Relaxed), BATCH);
    assert_eq!(pending(&core).unwrap().len(), 2);
    catalog(&core)
        .unwrap()
        .execute("UPDATE local_comic_enrichment SET next_attempt=0", [])
        .unwrap();
    let offline = batch(&core, |_, _, _| async { None }).await.unwrap();
    assert_eq!(offline, json!({"updated":0,"more":false}));
    assert_eq!(pending(&core).unwrap().len(), 2);
    let mut works = [json!({"title":"文件名","externalId":"RJ000000","metadataJson":{}})];
    apply(&core, &catalog(&core).unwrap(), &mut works).unwrap();
    assert_eq!(works[0]["title"], "官方名");
}

#[tokio::test]
async fn disable_cancels_requests_and_prevents_reentry() {
    let (_temp, core) = open();
    add(&core, 1, CODE_A, false);
    let started = Notify::new();
    let wait = batch(&core, |_, _, _| {
        started.notify_one();
        std::future::pending()
    });
    let duplicate = batch(&core, |_, _, _| async { panic!("duplicate") });
    let disable = async {
        started.notified().await;
        core.set_setting("voiceComic.localOnlineMetadata", &json!(false))
            .unwrap();
    };
    let (done, other, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(biased; wait, duplicate, disable)
    })
    .await
    .unwrap();
    assert_eq!(done.unwrap(), json!({"updated":0,"more":false}));
    assert_eq!(other.unwrap(), json!({"updated":0,"more":false}));
    batch(&core, |_, _, _| async { panic!("disabled") })
        .await
        .unwrap();
    core.set_setting("voiceComic.enabled", &json!(false))
        .unwrap();
    core.set_setting("voiceComic.localOnlineMetadata", &json!(true))
        .unwrap();
    batch(&core, |_, _, _| async { panic!("library disabled") })
        .await
        .unwrap();
}

#[tokio::test]
async fn new_folder_while_busy_is_queried_once_and_receives_both_updates() {
    let (_temp, core) = open();
    add(&core, 1, CODE_A, true);
    let first = batch(&core, |url, _, _| {
        assert!(url.ends_with(CODE_A));
        add(&core, 2, CODE_B, true);
        async { Some(sample(CODE_A)) }
    });
    let second = batch(&core, |url, _, _| {
        assert!(url.ends_with(CODE_B));
        async { Some(sample(CODE_B)) }
    });
    let (one, both) = tokio::join!(biased; first, second);
    assert_eq!(one.unwrap()["updated"], 1);
    assert_eq!(both.unwrap()["updated"], 2);
    let idle = batch(&core, |_, _, _| async { panic!("already cached") })
        .await
        .unwrap();
    assert_eq!(idle, json!({"updated":0, "more":false}));
}

#[test]
fn relocated_cache_only_trusts_current_app_directory_and_retries_missing_files() {
    let (temp, core) = open();
    add(&core, 1, CODE_A, false);
    add(&core, 1, CODE_B, false);
    for code in [CODE_A, CODE_B] {
        assert!(store(&core, code, product(&sample(code), code), Some(cover())).unwrap());
    }
    drop(core);
    let moved = temp.path().join("moved");
    std::fs::rename(temp.path().join("state"), &moved).unwrap();
    std::fs::remove_file(moved.join(format!("covers/comic-{CODE_B}.jpg"))).unwrap();
    let core = Core::open(moved.clone()).unwrap();
    rebind_covers(&core).unwrap();
    let path: String = catalog(&core)
        .unwrap()
        .query_row(
            "SELECT cover_path FROM local_comic_enrichment WHERE code=?",
            [CODE_A],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        std::path::PathBuf::from(path),
        crate::library::canonical(&moved)
            .unwrap()
            .join("covers/comic-BJ000001.jpg")
    );
    let remaining = pending(&core).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].code, CODE_B);
    assert!(remaining[0].needs_cover);
}

#[tokio::test]
async fn removal_while_lookup_is_pending_stops_cover_and_cache_writes() {
    let (_temp, core) = open();
    add(&core, 1, CODE_A, false);
    let result = batch(&core, |url, _, _| {
        assert!(url.starts_with("https://www.dlsite.com/"));
        catalog(&core)
            .unwrap()
            .execute("DELETE FROM local_comic_works", [])
            .unwrap();
        async { Some(sample(CODE_A)) }
    })
    .await
    .unwrap();
    assert_eq!(result["updated"], 0);
    let count: i64 = catalog(&core)
        .unwrap()
        .query_row("SELECT count(*) FROM local_comic_enrichment", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(count, 0);
}
