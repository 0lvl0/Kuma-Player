use super::{super::*, Backoff, CAPACITY, FIRST, REPEATED};
use cache::BLOCK;
use std::{
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};
use tokio::time::{sleep, timeout, Instant};

#[tokio::test]
async fn transport_resets_share_a_retry_and_a_complete_block_clears_the_failure() {
    use std::sync::atomic::AtomicBool;
    use tokio::io::AsyncWriteExt;
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let raw = format!("http://{}/song.mp3", listener.local_addr().unwrap());
    let hits = Arc::new(AtomicUsize::new(0));
    let count = hits.clone();
    let online = Arc::new(AtomicBool::new(false));
    let available = online.clone();
    let server = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let _ = socket.read(&mut [0; 1024]).await;
            count.fetch_add(1, Ordering::SeqCst);
            if available.load(Ordering::SeqCst) {
                socket.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-1/2\r\nContent-Length: 2\r\nContent-Type: audio/mpeg\r\n\r\nok").await.unwrap();
                // Only the failing requests should reset the connection. Let
                // the successful client consume the entire length on Windows.
                let _ = socket.read(&mut [0; 1]).await;
            }
        }
    });
    let url = core.remote_url(&raw, None, "fixture", true);
    let key = (digest("fixture", &raw), 0, 0);
    let read = || core.http.get(&url).send();
    assert_eq!(read().await.unwrap().status(), 502);
    let mut readers = tokio::task::JoinSet::new();
    for _ in 0..7 {
        let request = read();
        readers.spawn(async move { request.await.unwrap().status() });
    }
    let mut results = Vec::new();
    while let Some(result) = readers.join_next().await {
        results.push(result.unwrap());
    }
    let attempts = hits.load(Ordering::SeqCst);
    eprintln!("initial reset and seven concurrent reopens: {attempts} upstream attempts");
    assert_eq!(attempts, 2);
    assert!(results.iter().all(|code| *code == 502));
    assert!(core.media.downloads.backoff.pending(&key, None).is_some());
    assert_eq!(core.media.cache.stats(GIB).await.unwrap()["usedBytes"], 0);
    online.store(true, Ordering::SeqCst);
    assert_eq!(read().await.unwrap().bytes().await.unwrap(), "ok");
    assert_eq!(hits.load(Ordering::SeqCst), 3);
    assert!(core.media.downloads.backoff.pending(&key, None).is_none());
    assert_eq!(core.media.cache.stats(GIB).await.unwrap()["usedBytes"], 2);
    server.abort();
}

#[test]
fn retry_history_is_bounded_and_scoped_to_the_exact_failed_range() {
    let backoff = Backoff::default();
    let key = ("track".to_owned(), 17, 0);
    let short = Some((17 * BLOCK + BLOCK - 1024, 18 * BLOCK - 1));
    let status = StatusCode::SERVICE_UNAVAILABLE;
    let start = Instant::now();
    backoff.observe(&key, None, status);
    assert!(backoff.pending(&key, None).unwrap().0 >= start + FIRST);
    assert!(backoff.pending(&key, short).is_none());
    for other in [("track", 17, 1), ("track", 18, 0), ("other", 17, 0)] {
        assert!(backoff
            .pending(&(other.0.into(), other.1, other.2), None)
            .is_none());
    }
    backoff.observe(&key, None, status);
    assert!(backoff.pending(&key, None).unwrap().0 >= start + REPEATED);
    backoff.observe(&key, None, StatusCode::PARTIAL_CONTENT);
    assert!(backoff.pending(&key, None).is_none());
    for i in 0..1000 {
        backoff.observe(&("track".into(), i, 0), None, status);
    }
    assert_eq!(backoff.0.lock().unwrap().len(), CAPACITY);
    assert!(backoff.pending(&key, None).is_none());
}

#[tokio::test]
async fn seven_reopens_share_a_retry_without_holding_a_lock_or_download_slot() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let attempts = Arc::new(AtomicUsize::new(0));
    let count = attempts.clone();
    let app = Router::new().route(
        "/song.wav",
        get(move |headers: HeaderMap| {
            let count = count.clone();
            async move {
                let total = BLOCK + 2;
                let span = Range::parse(headers[header::RANGE].to_str().ok(), total).unwrap();
                if span.start == 0 && count.fetch_add(1, Ordering::SeqCst) < 2 {
                    return StatusCode::SERVICE_UNAVAILABLE.into_response();
                }
                span.response(
                    total,
                    "audio/wav",
                    Body::from(vec![42; (span.end - span.start + 1) as usize]),
                )
            }
        }),
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let raw = format!("http://{}/song.wav", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let url = core.remote_url(&raw, None, "me", true);
    let key = (digest("me", &raw), 0, 0);
    let downloads = &core.media.downloads;
    let idle_slots = || {
        let mut slots = Vec::new();
        while let Some(slot) = downloads.try_reserve() {
            slots.push(slot);
        }
        slots.len()
    };
    let capacity = idle_slots();
    let read = || {
        core.http
            .get(&url)
            .header(header::RANGE, "bytes=0-1")
            .send()
    };
    assert_eq!(read().await.unwrap().status(), 503);
    let mut readers = tokio::task::JoinSet::new();
    for _ in 0..7 {
        let request = read();
        readers.spawn(async move { request.await.unwrap().status() });
    }
    sleep(Duration::from_millis(50)).await;
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    assert_eq!(idle_slots(), capacity);
    assert!(downloads.gate(&key).lock.try_lock().is_ok());
    let warm = core
        .dispatch(
            "mediaCache:prefetchAudio",
            json!({"url":url,"workId":"fixture"}),
        )
        .await
        .unwrap();
    assert_eq!(warm["status"], "skipped");
    let seek = core
        .http
        .get(&url)
        .header(header::RANGE, format!("bytes={BLOCK}-"))
        .send();
    let result = timeout(Duration::from_millis(500), seek)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result.bytes().await.unwrap().as_ref(), &[42, 42]);
    while let Some(result) = readers.join_next().await {
        assert_eq!(result.unwrap(), 503);
    }
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    assert_eq!(
        core.dispatch("diagnostics:list", Value::Null)
            .await
            .unwrap()[0]["count"],
        2
    );
    // A later successful reply resets the short delay and is shared as usual.
    let (a, b) = tokio::join!(read(), read());
    for response in [a, b] {
        assert_eq!(response.unwrap().bytes().await.unwrap().as_ref(), &[42, 42]);
    }
    assert_eq!(attempts.load(Ordering::SeqCst), 3);
    assert!(downloads.backoff.pending(&key, None).is_none());
    server.abort();
}

#[tokio::test]
async fn dropping_a_wait_issues_no_request_and_a_cache_clear_starts_fresh() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let count = hits.clone();
    let app = Router::new().route(
        "/track.mp3",
        get(move || {
            count.fetch_add(1, Ordering::SeqCst);
            async { StatusCode::SERVICE_UNAVAILABLE }
        }),
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let raw = format!("http://{}/track.mp3", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let url = core.remote_url(&raw, None, "me", true);
    let Some(Source::Remote(source)) = core.media.lookup(&url) else {
        unreachable!()
    };
    let read = || core.http.get(&url).send();
    assert_eq!(read().await.unwrap().status(), 503);
    let key = (source.key.clone(), 0, core.media.cache.epoch());
    let (until, _) = core.media.downloads.backoff.pending(&key, None).unwrap();
    let waiting = stream::piece(&core, &source, 0, key.2, None);
    assert!(timeout(Duration::from_millis(50), waiting).await.is_err());
    core.dispatch("mediaCache:clear", Value::Null)
        .await
        .unwrap();
    let result = timeout(Duration::from_millis(500), read())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result.status(), 503);
    tokio::time::sleep_until(until + Duration::from_millis(50)).await;
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    server.abort();
}

#[tokio::test]
async fn status_filtering_and_cache_hits_do_not_penalize_unrelated_reads() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let app =
        Router::new().route(
            "/{code}/{name}",
            get(|Route((code, _)): Route<(u16, String)>| async move {
                StatusCode::from_u16(code).unwrap()
            }),
        );
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for (code, file, cache, delayed) in [
        (403, "a.mp3", true, false),
        (416, "b.mp3", true, false),
        (503, "image.jpg", true, false),
        (503, "image.mp3", false, false),
        (408, "a.mp3", true, true),
        (429, "b.mp4", true, true),
        (502, "c.wav", true, true),
    ] {
        let raw = format!("{origin}/{code}/{file}");
        let url = core.remote_url(&raw, None, "me", cache);
        let key = (digest("me", &raw), 0, 0);
        let read = || {
            core.http
                .get(&url)
                .header(header::RANGE, "bytes=0-1")
                .send()
        };
        assert_eq!(read().await.unwrap().status(), code);
        let pending = core.media.downloads.backoff.pending(&key, None);
        assert_eq!(pending.is_some(), delayed);
        if delayed {
            core.media
                .cache
                .put(
                    key.0,
                    0,
                    cache::Block {
                        total: 2,
                        mime: "audio/wav".into(),
                        tag: String::new(),
                        bytes: axum::body::Bytes::from_static(b"ok"),
                    },
                    0,
                    GIB,
                )
                .await
                .unwrap();
            let hit = timeout(Duration::from_millis(500), read())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(hit.bytes().await.unwrap(), "ok");
        }
    }
    server.abort();
}
