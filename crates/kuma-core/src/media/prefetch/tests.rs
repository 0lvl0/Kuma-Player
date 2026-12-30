use super::*;
use axum::{body::Bytes, Json};
use cache::BLOCK;
use std::sync::atomic::{AtomicUsize, Ordering};
use tempfile::tempdir;
use tokio::{sync::Notify, time::timeout};

const PREFETCH: &str = "mediaCache:prefetchAudio";
const DEADLINE: Duration = Duration::from_secs(3);

async fn site(router: Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (base, task)
}

fn payload(url: &str) -> Value {
    json!({"workId":"test","url":url,"type":"audio"})
}

#[tokio::test]
async fn only_the_granted_first_block_is_warmed_and_playback_reuses_it_offline() {
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let count = hits.clone();
    let router = Router::new()
        .route("/api/health", get(|| async { "OK" }))
        .route("/api/auth/me", axum::routing::post(|| async { Json(json!({"token":"test-session"})) }))
        .route("/api/works", get(|| async { Json(json!({"works":[{"id":1}]})) }))
        .route("/api/tracks/1", get(|| async {
            Json(json!([{"type":"audio","title":"sample.mp3","hash":"1","mediaStreamUrl":"/api/media/1"}]))
        }))
        .route("/api/media/1", get(move |headers:HeaderMap| {
            count.fetch_add(1, Ordering::SeqCst);
            async move {
                assert_eq!(headers[header::AUTHORIZATION], "Bearer test-session");
                let expected = format!("bytes=0-{}",BLOCK-1);
                assert_eq!(headers[header::RANGE], expected);
                Range::parse(Some(&expected), 8*BLOCK).unwrap()
                    .response(8*BLOCK, "audio/mpeg", Body::from(vec![42;BLOCK as usize]))
            }
        }));
    let (base, site) = site(router).await;
    let root = core
        .dispatch(
            "kikoeru:connect",
            json!({"serverUrl":base,"username":"listener","password":"test"}),
        )
        .await
        .unwrap();
    let id = &root["root"]["id"];
    let tracks = core
        .dispatch("kikoeru:getTracks", json!({"rootId":id,"workId":"1"}))
        .await
        .unwrap();
    let audio = &tracks["mediaFiles"][0];
    let args = json!({"url":audio["url"],"workId":format!("kikoeru:root-{id}:1"),
        "relativePath":audio["relativePath"],"type":"audio","sizeBytes":8*BLOCK});
    let mut wrong = args.clone();
    wrong["workId"] = json!("kikoeru:root-1:99");
    assert!(core.dispatch(PREFETCH, wrong).await.is_err());
    assert!(core
        .dispatch(PREFETCH, payload(&format!("{base}/unapproved.mp3")))
        .await
        .is_err());
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    let routes = core.media.sources.read().unwrap().len();
    for _ in 0..2 {
        assert_eq!(
            core.dispatch(PREFETCH, args.clone()).await.unwrap()["status"],
            "ready"
        );
    }
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    assert_eq!(core.media.sources.read().unwrap().len(), routes);
    assert_eq!(
        core.media.cache.stats(GIB).await.unwrap()["usedBytes"],
        BLOCK
    );
    assert_eq!(
        core.dispatch(
            "mediaCache:audioStatus",
            json!({"workId":args["workId"],"tracks":[args]})
        )
        .await
        .unwrap(),
        json!([])
    );
    site.abort();
    let handle = core
        .dispatch("mediaCache:resolve", args.clone())
        .await
        .unwrap();
    let read = || {
        core.http
            .get(handle.as_str().unwrap())
            .header("Range", "bytes=1-3")
            .send()
    };
    assert_eq!(
        read().await.unwrap().bytes().await.unwrap().as_ref(),
        &[42; 3]
    );
    core.db
        .lock()
        .unwrap()
        .execute("UPDATE library_roots SET status='removed'", [])
        .unwrap();
    assert!(core.dispatch(PREFETCH, args).await.is_err());
    assert_eq!(read().await.unwrap().status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn unsupported_inputs_and_unbounded_or_wrong_content_do_not_fill_the_cache() {
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let count = hits.clone();
    let router = Router::new()
        .route(
            "/ignored.mp3",
            get(move || {
                count.fetch_add(1, Ordering::SeqCst);
                async {
                    let stream = async_stream::stream! {
                        yield Ok::<_,std::io::Error>(b"ab".as_slice());
                        std::future::pending::<()>().await;
                    };
                    Response::builder()
                        .header(header::CONTENT_LENGTH, BLOCK * 20)
                        .header(header::CONTENT_TYPE, "audio/mpeg")
                        .body(Body::from_stream(stream))
                        .unwrap()
                }
            }),
        )
        .route(
            "/login.mp3",
            get(|| async { axum::response::Html("login") }),
        );
    let (base, site) = site(router).await;
    let raw = format!("{base}/ignored.mp3");
    let video = core.remote_url(&format!("{base}/clip.mp4"), None, "sample", true);
    let image = core.remote_url(&raw, None, "sample", false);
    let local = core.local_url(Path::new("/unused.mp3"));
    let login = core.remote_url(&format!("{base}/login.mp3"), None, "sample", true);
    let audio = core.remote_url(&raw, None, "sample", true);
    for url in [local, video, image, login, audio] {
        let result = timeout(DEADLINE, core.dispatch(PREFETCH, payload(&url)))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result["status"], "skipped");
    }
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    assert_eq!(core.media.cache.stats(GIB).await.unwrap()["entryCount"], 0);
    site.abort();
}

#[tokio::test]
async fn playback_preempts_a_warmup_waiting_on_headers() {
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let waiting = Arc::new(Notify::new());
    let signal = waiting.clone();
    let hits = Arc::new(AtomicUsize::new(0));
    let router = Router::new().route(
        "/track.mp3",
        get(move || {
            let first = hits.fetch_add(1, Ordering::SeqCst) == 0;
            let signal = signal.clone();
            async move {
                if first {
                    signal.notify_one();
                    std::future::pending::<()>().await;
                }
                ([(header::CONTENT_TYPE, "audio/mpeg")], "play")
            }
        }),
    );
    let (base, site) = site(router).await;
    let url = core.remote_url(&format!("{base}/track.mp3"), None, "sample", true);
    let owner = core.clone();
    let args = payload(&url);
    let task = tokio::spawn(async move { owner.dispatch(PREFETCH, args).await });
    timeout(DEADLINE, waiting.notified()).await.unwrap();
    assert_eq!(
        core.dispatch(PREFETCH, payload(&url)).await.unwrap()["status"],
        "skipped"
    );
    let response = timeout(DEADLINE, core.http.get(url).send())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response.bytes().await.unwrap(), "play");
    assert_eq!(task.await.unwrap().unwrap()["status"], "cancelled");
    site.abort();
}

#[tokio::test]
async fn cancelling_an_inflight_warmup_preserves_real_readers_and_discards_unused_bytes() {
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let waiting = Arc::new(Notify::new());
    let signal = waiting.clone();
    let finish = Arc::new(Notify::new());
    let release = finish.clone();
    let hits = Arc::new(AtomicUsize::new(0));
    let count = hits.clone();
    let router = Router::new().route(
        "/track.mp3",
        get(move || {
            count.fetch_add(1, Ordering::SeqCst);
            let signal = signal.clone();
            let release = release.clone();
            async move {
                let stream = async_stream::stream! {
                    yield Ok::<_,std::io::Error>(b"abc".as_slice());
                    signal.notify_one();
                    release.notified().await;
                    yield Ok(b"def".as_slice());
                };
                Range::parse(Some("bytes=0-5"), 6).unwrap().response(
                    6,
                    "audio/mpeg",
                    Body::from_stream(stream),
                )
            }
        }),
    );
    let (base, site) = site(router).await;
    let raw = format!("{base}/track.mp3");
    for listen in [true, false] {
        let scope = if listen { "playing" } else { "only-warming" };
        let url = core.remote_url(&raw, None, scope, true);
        let owner = core.clone();
        let args = payload(&url);
        let task = tokio::spawn(async move { owner.dispatch(PREFETCH, args).await });
        timeout(DEADLINE, waiting.notified()).await.unwrap();
        let key = (digest(scope, &raw), 0, 0);
        let active = || core.media.downloads.is_active(&key);
        timeout(DEADLINE, async {
            while !active() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        if listen {
            let mut response = timeout(DEADLINE, core.http.get(url).send())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(response.chunk().await.unwrap().unwrap(), "abc");
            let thumb = thumbnail::Key::Remote("sample".into());
            core.media.thumbnails.save(
                thumb,
                Bytes::from_static(b"preview"),
                std::time::Instant::now(),
            );
            let active = core.media_stats();
            assert_eq!(active["thumbnailBytes"], 7);
            assert_eq!(active["prefetchActive"], 1);
            assert_eq!(active["activeDownloads"], 1);
            core.handle_memory_pressure();
            let after = core.media_stats();
            assert_eq!(after["thumbnailCount"], 0);
            assert_eq!(after["remoteRouteBytes"], 0);
            assert_eq!(after["prefetchActive"], 0);
            assert_eq!(after["activeDownloads"], 1);
            assert!(core
                .media
                .thumbnails
                .get(&thumbnail::Key::Remote("sample".into()), Duration::MAX)
                .is_none());
            assert_eq!(task.await.unwrap().unwrap()["status"], "cancelled");
            finish.notify_one();
            assert_eq!(
                timeout(DEADLINE, response.bytes()).await.unwrap().unwrap(),
                "def"
            );
        } else {
            core.dispatch(PREFETCH, Value::Null).await.unwrap();
            assert_eq!(task.await.unwrap().unwrap()["status"], "cancelled");
            timeout(DEADLINE, async {
                while active() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
        }
    }
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    assert_eq!(core.media.cache.stats(GIB).await.unwrap()["usedBytes"], 6);
    assert_eq!(
        core.dispatch("diagnostics:list", Value::Null)
            .await
            .unwrap(),
        json!([])
    );
    site.abort();
}

#[test]
fn cancel_or_newer_selection_wins_during_a_pending_lookup() {
    let slot = Slot::default();
    let stale = slot.begin().unwrap();
    slot.cancel();
    assert!(slot.replace(stale, "late").is_none());
    let first = slot.begin().unwrap();
    let second = slot.begin().unwrap();
    let mut live = slot.replace(second, "second").unwrap();
    assert!(slot.replace(first, "first").is_none());
    assert!(slot.replace(slot.begin().unwrap(), "second").is_none());
    assert_eq!(live.try_recv(), Err(oneshot::error::TryRecvError::Empty));
    slot.cancel();
    assert_eq!(live.try_recv(), Err(oneshot::error::TryRecvError::Closed));
}

#[test]
fn mobile_network_change_blocks_delayed_and_pending_prefetch_until_allowed() {
    use std::sync::atomic::AtomicBool;

    static ALLOWED: AtomicBool = AtomicBool::new(true);
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.set_prefetch_policy(|| ALLOWED.load(Ordering::Acquire));
    let slot = &core.media.prefetch;
    let mut active = slot.replace(slot.begin().unwrap(), "active").unwrap();
    let pending = slot.begin().unwrap();
    ALLOWED.store(false, Ordering::Release);
    assert!(slot.replace(pending, "pending").is_none());
    core.cancel_prefetch();
    assert_eq!(active.try_recv(), Err(oneshot::error::TryRecvError::Closed));
    assert!(slot.begin().is_none());
    ALLOWED.store(true, Ordering::Release);
    assert!(slot.replace(pending, "stale").is_none());
    assert!(slot.replace(slot.begin().unwrap(), "resumed").is_some());
}
