use super::*;
use crate::services;
use image::{DynamicImage, GenericImageView};
use reqwest::{header, StatusCode};
use serde_json::{json, Value};
use std::fs;

struct Fixture {
    core: Arc<Core>,
    dir: tempfile::TempDir,
    root: PathBuf,
    id: u64,
}

impl Fixture {
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().join("profile")).unwrap();
        core.set_setting("voiceComic.enabled", &json!(true))
            .unwrap();
        core.start_media().await.unwrap();
        let root = dir.path().join("private-catalog");
        fs::create_dir_all(root.join("海风")).unwrap();
        fs::write(root.join("海风/movie.mp4"), b"0123456789").unwrap();
        fs::write(root.join("海风/movie.lrc"), "[00:01]test").unwrap();
        DynamicImage::new_rgb8(1200, 800)
            .save(root.join("海风/cover.jpg"))
            .unwrap();
        let result = services::add_local_comic_folder(&core, root.clone())
            .await
            .unwrap();
        let id = result["roots"][0]["id"].as_u64().unwrap();
        Self {
            core,
            dir,
            root,
            id,
        }
    }

    async fn work(&self) -> Value {
        self.core
            .dispatch("voiceComic:localList", Value::Null)
            .await
            .unwrap()[0]
            .take()
    }

    async fn remove(&self) {
        self.core
            .dispatch("voiceComic:localRemove", json!({"rootId":self.id}))
            .await
            .unwrap();
    }

    async fn denied(&self, url: &str) {
        let response = self.core.http.get(url).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(self
            .core
            .dispatch("mediaCache:resolve", json!({"url":url}))
            .await
            .is_err());
    }
}

fn movie(work: &Value) -> &str {
    work["mediaFiles"]
        .as_array()
        .unwrap()
        .iter()
        .find(|file| file["type"] == "video")
        .unwrap()["url"]
        .as_str()
        .unwrap()
}

#[tokio::test]
async fn local_comic_streams_ranges_previews_and_subtitles_only_while_authorized() {
    let fixture = Fixture::new().await;
    let core = &fixture.core;
    let work = fixture.work().await;
    assert!(!work.to_string().contains("private-catalog"));
    let video = movie(&work);
    assert!(core.durable_url(video).is_none());
    let part = core
        .http
        .get(video)
        .header(header::RANGE, "bytes=2-5")
        .send()
        .await
        .unwrap();
    assert_eq!(part.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(part.headers()[header::CONTENT_RANGE], "bytes 2-5/10");
    assert_eq!(part.headers()[header::CONTENT_TYPE], "video/mp4");
    assert_eq!(part.bytes().await.unwrap(), "2345");
    let cover = work["coverPath"].as_str().unwrap();
    let prefix = cover.strip_suffix("/file.jpg").unwrap();
    let preview = format!("{prefix}/preview.jpg");
    let bytes = core
        .http
        .get(&preview)
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert_eq!(
        image::load_from_memory(&bytes).unwrap().dimensions(),
        (600, 400)
    );
    assert_eq!(
        core.http
            .get(cover)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap(),
        fs::read(fixture.root.join("海风/cover.jpg")).unwrap()
    );
    let sub = work["subtitleFiles"][0]["url"].as_str().unwrap();
    let cues = core
        .dispatch("subtitle:parse", json!({"path":sub}))
        .await
        .unwrap();
    assert_eq!(cues[0]["sourceText"], "test");
    assert!(subtitle_bytes(core, sub, 2).await.is_err());
    assert!(subtitle_bytes(core, video, 128).await.is_err());
    assert!(core.media.sources.read().unwrap().is_empty());
    core.set_setting("voiceComic.enabled", &json!(false))
        .unwrap();
    fixture.denied(video).await;
    fixture.denied(&preview).await;
    assert!(core
        .dispatch("subtitle:parse", json!({"path":sub}))
        .await
        .is_err());
    core.set_setting("voiceComic.enabled", &json!(true))
        .unwrap();
    fixture.remove().await;
    for url in [cover, &preview, video, sub] {
        fixture.denied(url).await;
    }
}

#[tokio::test]
async fn local_comic_rescan_never_retargets_an_old_link() {
    let fixture = Fixture::new().await;
    let core = &fixture.core;
    let before = fixture.work().await;
    let old_link = movie(&before);
    fs::write(fixture.root.join("海风/movie.mp4"), b"new edition").unwrap();
    fixture.denied(old_link).await;
    core.dispatch("voiceComic:localRescan", json!({"rootId":fixture.id}))
        .await
        .unwrap();
    let after = fixture.work().await;
    let new_link = movie(&after);
    assert_ne!(new_link, old_link);
    fixture.denied(old_link).await;
    assert_eq!(
        core.http
            .get(new_link)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap(),
        "new edition"
    );
    // A mismatched folder grant must not turn into a prefix-string match.
    let sibling = fixture.dir.path().join("private");
    fs::create_dir(&sibling).unwrap();
    let sibling = library::canonical(&sibling).unwrap();
    core.db
        .lock()
        .unwrap()
        .execute(
            "UPDATE local_comic_roots SET path=?",
            [sibling.to_str().unwrap()],
        )
        .unwrap();
    fixture.denied(new_link).await;
}

#[cfg(unix)]
#[tokio::test]
async fn local_comic_rejects_links_installed_after_scanning_even_with_identical_metadata() {
    let fixture = Fixture::new().await;
    let work = fixture.work().await;
    let album = fixture.root.join("海风");
    let moved = fixture.dir.path().join("outside");
    fs::rename(&album, &moved).unwrap();
    std::os::unix::fs::symlink(moved, album).unwrap();
    fixture.denied(movie(&work)).await;
    fixture.denied(work["coverPath"].as_str().unwrap()).await;
}

#[tokio::test]
async fn local_comic_cached_artwork_requires_a_live_work_and_the_managed_cache_path() {
    let fixture = Fixture::new().await;
    let core = &fixture.core;
    let profile = library::canonical(&core.data_dir).unwrap();
    let name = "comic-RJ01234567.jpg";
    let managed = profile.join("covers").join(name);
    let unrelated = profile.join(name);
    fs::create_dir_all(managed.parent().unwrap()).unwrap();
    fs::write(&managed, b"artwork").unwrap();
    fs::write(&unrelated, b"other").unwrap();
    let wrong = {
        let db = core.db.lock().unwrap();
        db.execute(
            "UPDATE local_comic_works SET code='RJ01234567',cover=NULL",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO local_comic_enrichment(code,metadata_json,cover_path,next_attempt)
                    VALUES ('RJ01234567','{}',?,0)",
            [unrelated.to_str().unwrap()],
        )
        .unwrap();
        core.media
            .comic_cover(db.last_insert_rowid() as u64, unrelated.to_str().unwrap())
    };
    fixture.denied(&wrong).await;
    core.db
        .lock()
        .unwrap()
        .execute(
            "UPDATE local_comic_enrichment SET cover_path=?",
            [managed.to_str().unwrap()],
        )
        .unwrap();
    let work = fixture.work().await;
    let url = work["coverPath"].as_str().unwrap();
    assert_eq!(
        core.http
            .get(url)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap(),
        "artwork"
    );
    fixture.remove().await;
    fixture.denied(url).await;
}
