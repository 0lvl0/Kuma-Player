use super::*;
use crate::{
    library,
    media::{cache::BLOCK, Range},
};
use axum::{
    http::{header, HeaderMap, StatusCode},
    routing::get as route_get,
    Router,
};
use serde_json::json;
use std::{
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};
use tokio::{sync::Notify, time::timeout};

const TOTAL: u64 = 46_080_044;
const WAIT: Duration = Duration::from_secs(3);

async fn site(app: Router) -> (String, tokio::task::JoinHandle<()>) {
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", socket.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    (base, server)
}

async fn get(core: &Core, url: &str, range: &str) -> reqwest::Response {
    timeout(WAIT, core.http.get(url).header(header::RANGE, range).send())
        .await
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn native_local_and_prefetched_remote_serve_exact_long_ranges_and_cold_seek_tails() {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().join("state")).unwrap();
    core.start_media().await.unwrap();
    let dir = temp.path().canonicalize().unwrap().join("music");
    std::fs::create_dir(&dir).unwrap();
    let file = dir.join("track.wav");
    std::fs::File::create(&file)
        .unwrap()
        .set_len(TOTAL)
        .unwrap();
    library::allow_scan(&core, &dir).unwrap();
    let scan = core
        .dispatch(
            "library:scan",
            json!({"rootPath":dir,"workDirectoryDepth":0}),
        )
        .await
        .unwrap();
    // Use the catalog's path spelling, including ordinary Windows drive names.
    let file = std::path::Path::new(scan["rootPath"].as_str().unwrap()).join("track.wav");
    let (local, _local) = core.native_route(file.to_str().unwrap(), None, true, &Value::Null);

    let hits = Arc::new(AtomicUsize::new(0));
    let counter = hits.clone();
    let app = Router::new()
        .route(
            "/track.wav",
            route_get(move |headers: HeaderMap| {
                let counter = counter.clone();
                async move {
                    let span = Range::parse(Some(headers[header::RANGE].to_str().unwrap()), TOTAL)
                        .unwrap();
                    if span.start == 0 {
                        counter.fetch_add(1, Ordering::SeqCst);
                    }
                    // Requests on the wire stay bounded, even for large decoder reads.
                    assert!(span.end - span.start < BLOCK);
                    let bytes = vec![42; (span.end - span.start + 1) as usize];
                    span.response(TOTAL, "audio/wav", Body::from(bytes))
                }
            }),
        )
        .route(
            "/no-range.wav",
            route_get(|| async { vec![41; BLOCK as usize + 100] }),
        );
    let (base, server) = site(app).await;
    let raw = format!("{base}/track.wav");
    let web = core.remote_url(&raw, None, "fixture", true);
    let result = core
        .dispatch(
            "mediaCache:prefetchAudio",
            json!({"url":web,"workId":"fixture","type":"audio"}),
        )
        .await
        .unwrap();
    assert_eq!(result["status"], "ready");
    let (remote, _remote) = core.native_route(&raw, Some("fixture"), true, &Value::Null);
    assert_ne!(web, remote);
    let offset = 11 * BLOCK - 8236;
    for (url, expected) in [(&local, 0), (&remote, 42)] {
        for (start, end) in [
            (0, 1),
            (offset, offset + 65535),
            (TOTAL - 8236, TOTAL - 1),
            (0, BLOCK + 511),
        ] {
            let response = get(&core, url, &format!("bytes={start}-{end}")).await;
            assert_eq!(response.status(), 206);
            assert_eq!(
                response.headers()[header::CONTENT_RANGE],
                format!("bytes {start}-{end}/{TOTAL}")
            );
            let body = response.bytes().await.unwrap();
            assert_eq!(body.len() as u64, end - start + 1);
            assert!(body.iter().all(|b| *b == expected));
        }
        let suffix = get(&core, url, "bytes=-32").await;
        assert_eq!(suffix.bytes().await.unwrap().len(), 32);
        let whole = get(&core, url, "bytes=0-").await;
        assert_eq!(whole.content_length(), Some(TOTAL));
        assert_eq!(
            whole.headers()[header::CONTENT_RANGE],
            format!("bytes 0-{}/{TOTAL}", TOTAL - 1)
        );
        let mut whole = whole;
        let mut count = 0;
        while let Some(chunk) = whole.chunk().await.unwrap() {
            count += chunk.len() as u64;
        }
        assert_eq!(count, TOTAL);
    }
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    let (plain, _plain) = core.native_route(
        &format!("{base}/no-range.wav"),
        Some("fixture"),
        true,
        &Value::Null,
    );
    for (range, len) in [("bytes=0-1", 2), ("bytes=10-19", 10), ("bytes=-12", 12)] {
        let response = get(&core, &plain, range).await;
        assert_eq!(response.status(), 206);
        assert_eq!(response.bytes().await.unwrap().len(), len);
    }
    server.abort();
}

#[tokio::test]
async fn media_names_route_ogg_by_the_file_extension_only() {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let remote = Some("fixture");
    let opaque = "http://127.0.0.1:12345/media?filename=take.ogg#clip.ogg";
    for (source, scope, relative, ext, convert) in [
        (opaque, remote, Some("本篇 #1/旁白 ? 试音.OGG"), "wav", true),
        (opaque, remote, Some("第一话 #1/旁白.mp3"), "mp3", false),
        (opaque, remote, Some("没有扩展名"), "bin", false),
        (opaque, remote, None, "bin", false),
        (
            "http://127.0.0.1:12345/track.ogg?token=a.b#c",
            remote,
            None,
            "wav",
            true,
        ),
        ("本机 #1/音声 ?.ogg", None, None, "wav", true),
    ] {
        let track = json!({"relativePath":relative});
        let (url, lease) = core.native_route(source, scope, true, &track);
        assert!(
            url.ends_with(&format!("/file.{ext}")),
            "{relative:?} {source}"
        );
        assert_eq!(lease.vorbis.is_some(), convert);
    }
}

#[tokio::test]
async fn late_decoder_requests_are_rejected_without_recording_a_playback_failure() {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    for audio in [true, false] {
        let (url, lease) = core.native_route("retired.wav", None, audio, &Value::Null);
        drop(lease);
        let response = get(&core, &url, "bytes=0-1").await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, no-store"
        );
    }
    let events = || core.diagnostics("diagnostics:list", &Value::Null).unwrap();
    assert_eq!(events(), json!([]));

    let (base, server) = site(Router::new()).await;
    let (url, _lease) = core.native_route(
        &format!("{base}/missing.mp3"),
        Some("fixture"),
        true,
        &Value::Null,
    );
    assert_eq!(
        get(&core, &url, "bytes=0-").await.status(),
        StatusCode::NOT_FOUND
    );
    let rows = events();
    assert_eq!(rows[0]["code"], 404);
    assert_eq!(rows[0]["kind"], "upstream");
    server.abort();
}

#[tokio::test]
async fn retiring_routes_interrupts_headers_and_streams_without_cancelling_shared_readers() {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let waiting = Arc::new(Notify::new());
    let signal = waiting.clone();
    let finish = Arc::new(Notify::new());
    let release = finish.clone();
    let app = Router::new()
        .route(
            "/wait.mp3",
            route_get(move || async move {
                signal.notify_one();
                std::future::pending::<String>().await
            }),
        )
        .route(
            "/stream.mp3",
            route_get(move || {
                let release = release.clone();
                async move {
                    let bytes = async_stream::stream! {
                        yield Ok::<_,std::io::Error>(b"abc".as_slice());
                        release.notified().await;
                        yield Ok(b"def".as_slice());
                    };
                    Range::parse(Some("bytes=0-5"), 6).unwrap().response(
                        6,
                        "audio/mpeg",
                        Body::from_stream(bytes),
                    )
                }
            }),
        );
    let (base, server) = site(app).await;
    let (pending, lease) = core.native_route(
        &format!("{base}/wait.mp3"),
        Some("fixture"),
        true,
        &Value::Null,
    );
    let task = tokio::spawn(core.http.get(&pending).send());
    timeout(WAIT, waiting.notified()).await.unwrap();
    drop(lease);
    let response = timeout(WAIT, task).await.unwrap().unwrap().unwrap();
    assert_eq!(response.status(), StatusCode::GONE);
    assert!(core.media.sources.read().unwrap().is_empty());
    timeout(Duration::from_millis(300), async {
        while core.media.downloads.stats().2 != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("retired decoder was still waiting for upstream headers");

    let raw = format!("{base}/stream.mp3");
    let web = core.remote_url(&raw, None, "fixture", true);
    let (native, lease) = core.native_route(&raw, Some("fixture"), true, &Value::Null);
    let mut first = get(&core, &native, "bytes=0-").await;
    let mut second = get(&core, &web, "bytes=0-").await;
    assert_eq!(first.chunk().await.unwrap().unwrap(), "abc");
    assert_eq!(second.chunk().await.unwrap().unwrap(), "abc");
    assert_eq!(core.media_stats()["nativeRoutes"], 1);
    core.handle_memory_pressure();
    assert_eq!(core.media_stats()["remoteRoutes"], 0);
    assert!(core.media.lookup(&web).is_some());
    assert!(core.media.lookup(&native).is_some());
    drop(lease);
    assert!(timeout(WAIT, first.bytes()).await.unwrap().is_err());
    finish.notify_one();
    assert_eq!(timeout(WAIT, second.bytes()).await.unwrap().unwrap(), "def");
    assert!(core.media.sources.read().unwrap().is_empty());
    assert!(core.media.lookup(&web).is_some());
    assert!(core.media.lookup(&native).is_none());
    server.abort();
}
