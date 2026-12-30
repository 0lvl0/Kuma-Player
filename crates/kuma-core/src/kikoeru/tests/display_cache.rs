use super::*;
use tokio::time::{timeout, Duration};

fn picture(level: u8) -> Bytes {
    let mut encoded = std::io::Cursor::new(Vec::new());
    image::RgbImage::from_pixel(1200, 40, image::Rgb([level; 3]))
        .write_to(&mut encoded, image::ImageFormat::Jpeg)
        .unwrap();
    Bytes::from(encoded.into_inner())
}

#[tokio::test]
async fn display_is_immediate_during_one_background_check_per_image() {
    delayed_update(false, false).await;
}

#[tokio::test]
async fn a_late_check_cannot_undo_a_cache_clear_or_publish_after_source_removal() {
    delayed_update(true, false).await;
    delayed_update(false, true).await;
}

async fn delayed_update(clear: bool, remove: bool) {
    let old = picture(10);
    let new = picture(180);
    let block = Arc::new(tokio::sync::Semaphore::new(0));
    let replies = block.clone();
    let replacement = new.clone();
    let original = old.clone();
    let reads = Arc::new(AtomicUsize::new(0));
    let count = reads.clone();
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/version" => Json("1.0").into_response(),
        path if path.starts_with("/api/works") => {
            Json(json!({"works":[{"id":42}]})).into_response()
        }
        "/api/cover/42" => {
            let i = count.fetch_add(1, Ordering::SeqCst);
            let headers = [
                (header::CONTENT_TYPE, "image/jpeg"),
                (header::CACHE_CONTROL, "max-age=0"),
            ];
            if i == 0 {
                return (headers, [(header::ETAG, "\"one\"")], original.clone()).into_response();
            }
            if i > 1 {
                return (headers, StatusCode::NOT_MODIFIED.into_response()).into_response();
            }
            let gate = replies.clone();
            let image = replacement.clone();
            let delayed = axum::body::Body::from_stream(futures_util::stream::once(async move {
                gate.acquire().await.unwrap().forget();
                Result::<_, std::io::Error>::Ok(image)
            }));
            (headers, [(header::ETAG, "\"two\"")], delayed).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.enable_image_updates();
    core.start_media().await.unwrap();
    let root = core
        .dispatch("kikoeru:connect", json!({"serverUrl":site.base}))
        .await
        .unwrap();
    let url = async |c: &Arc<Core>| {
        let page = c
            .dispatch("kikoeru:listWorks", json!({"rootId":root["root"]["id"]}))
            .await
            .unwrap();
        page["items"][0]["coverPath"].as_str().unwrap().to_owned()
    };
    let first = url(&core).await;
    assert_eq!(core.read_work_image(&first).await.unwrap(), old);
    assert_eq!(core.read_work_image(&first).await.unwrap(), old);
    assert_eq!(reads.load(Ordering::SeqCst), 1);
    drop(core);

    let reopened = Core::open(dir.path().into()).unwrap();
    reopened.enable_image_updates();
    reopened.start_media().await.unwrap();
    let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
    reopened.events(move |topic, payload| {
        if topic == "mediaCache:imageChanged" {
            let _ = tx.send(payload);
        }
    });
    let current = url(&reopened).await;
    let thumb = format!("{}/preview.jpg", current.rsplit_once('/').unwrap().0);
    timeout(Duration::from_secs(3), async {
        let reply = reopened
            .http
            .get(&thumb)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        assert_eq!(image::load_from_memory(&reply).unwrap().width(), 600);
        while reads.load(Ordering::SeqCst) < 2 {
            tokio::task::yield_now().await
        }
        for _ in 0..3 {
            assert_eq!(reopened.read_work_image(&current).await.unwrap(), old);
        }
    })
    .await
    .expect("a blocked server must not stall the local preview or original");
    assert!(events.is_empty());
    assert_eq!(reads.load(Ordering::SeqCst), 2);
    if clear {
        reopened
            .dispatch("mediaCache:clear", Value::Null)
            .await
            .unwrap();
    }
    if remove {
        database(&reopened)
            .unwrap()
            .execute("UPDATE library_roots SET status='removed'", [])
            .unwrap();
    }
    block.add_permits(1);
    if clear || remove {
        let weak = Arc::downgrade(&reopened);
        drop(reopened);
        timeout(Duration::from_secs(3), async {
            while weak.upgrade().is_some() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(events.is_empty());
        let db = Connection::open(dir.path().join("voice-comic-covers.sqlite")).unwrap();
        let stored = db
            .query_row("SELECT image FROM covers LIMIT 1", [], |row| {
                row.get::<_, Vec<u8>>(0)
            })
            .optional()
            .unwrap();
        if clear {
            assert!(stored.is_none());
        } else {
            assert_eq!(stored.as_deref(), Some(old.as_ref()));
        }
        return;
    }
    let digest = timeout(Duration::from_secs(3), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(digest.as_str().unwrap().len(), 64);
    assert!(current.contains(digest.as_str().unwrap()));
    assert_eq!(reopened.read_work_image(&current).await.unwrap(), new);
    assert_eq!(reads.load(Ordering::SeqCst), 2);
    assert_eq!(site.calls().last().unwrap().if_none_match, "\"one\"");
    assert!(events.is_empty());
}

#[tokio::test]
async fn absence_of_validator_uses_local_copy_and_compares_pixels_by_content() {
    let image = picture(32);
    let original = image.clone();
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/version" => Json("1.0").into_response(),
        path if path.starts_with("/api/works") => {
            Json(json!({"works":[{"id":42}]})).into_response()
        }
        "/api/cover/42" => (
            [
                (header::CONTENT_TYPE, "image/jpeg"),
                (header::CACHE_CONTROL, "max-age=0"),
            ],
            original.clone(),
        )
            .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let dir = tempdir().unwrap();
    let mut id = None;
    for pass in 1..=2 {
        let core = Core::open(dir.path().into()).unwrap();
        core.enable_image_updates();
        core.start_media().await.unwrap();
        let updates = Arc::new(AtomicUsize::new(0));
        let count = updates.clone();
        core.events(move |event, _| {
            if event == "mediaCache:imageChanged" {
                count.fetch_add(1, Ordering::Relaxed);
            }
        });
        if id.is_none() {
            id = Some(
                core.dispatch("kikoeru:connect", json!({"serverUrl":site.base}))
                    .await
                    .unwrap()["root"]["id"]
                    .clone(),
            );
        }
        let page = core
            .dispatch("kikoeru:listWorks", json!({"rootId":id}))
            .await
            .unwrap();
        let url = page["items"][0]["coverPath"].as_str().unwrap();
        for _ in 0..3 {
            assert_eq!(core.read_work_image(url).await.unwrap(), image);
        }
        let hits = || {
            site.calls()
                .into_iter()
                .filter(|r| r.path == "/api/cover/42")
                .count()
        };
        timeout(Duration::from_secs(3), async {
            while hits() < pass {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_millis(75)).await;
        assert_eq!(hits(), pass);
        assert_eq!(updates.load(Ordering::Relaxed), 0);
    }
}

#[tokio::test]
async fn stream_fallback_uses_the_existing_response_once() {
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/version" => Json("1.0").into_response(),
        path if path.starts_with("/api/works") => {
            Json(json!({"works":[{"id":42}]})).into_response()
        }
        "/api/tracks/42" => Json(json!([
            {"type":"image","title":"other.svg","hash":"x","mediaStreamUrl":"/api/media/vector"},
            {"type":"image","title":"large.jpg","hash":"y","mediaStreamUrl":"/api/media/large"},
        ]))
        .into_response(),
        "/api/media/vector" => {
            ([(header::CONTENT_TYPE, "image/svg+xml")], "<svg/>").into_response()
        }
        "/api/media/large" => (
            [(header::CONTENT_TYPE, "image/jpeg")],
            vec![1u8; (24 << 20) + 1],
        )
            .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.enable_image_updates();
    core.start_media().await.unwrap();
    let root = core
        .dispatch("kikoeru:connect", json!({"serverUrl":site.base}))
        .await
        .unwrap();
    let tracks = core
        .dispatch(
            "kikoeru:getTracks",
            json!({"rootId":root["root"]["id"],"workId":42}),
        )
        .await
        .unwrap();
    for (i, len) in [6, (24 << 20) + 1].into_iter().enumerate() {
        let url = tracks["mediaFiles"][i]["url"].as_str().unwrap();
        assert_eq!(
            core.read_work_image(url).await.unwrap_err(),
            "work-image-stream"
        );
        let reply = core
            .http
            .get(url)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        assert_eq!(reply.bytes().await.unwrap().len(), len);
    }
    assert_eq!(
        site.calls()
            .iter()
            .filter(|c| c.path.starts_with("/api/media/"))
            .count(),
        2
    );
}
