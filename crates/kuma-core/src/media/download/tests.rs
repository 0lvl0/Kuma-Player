use super::*;
use cache::BLOCK;
use stream::Piece;
use tokio::time::timeout;

#[test]
fn irregular_chunks_respect_the_validated_block_length() {
    let chunk = [42; 31_381];
    for length in [1, 98765, BLOCK as usize - 7, BLOCK as usize] {
        let mut data = Vec::new();
        while data.len() < length {
            let size = (length - data.len()).min(chunk.len());
            append(&mut data, &chunk[..size], length);
            assert!(data.capacity() <= length);
        }
        assert!(data.iter().all(|value| *value == 42));
    }
}

#[tokio::test]
async fn only_a_real_listener_turns_a_broken_warmup_into_a_retryable_failure() {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/sample.wav", listener.local_addr().unwrap());
    let finish = Arc::new(tokio::sync::Notify::new());
    let signal = finish.clone();
    let app = Router::new().route(
        "/sample.wav",
        get(move || {
            let signal = signal.clone();
            async move {
                let stream = async_stream::stream! {
                    yield Ok::<_,io::Error>(b"ab".as_slice());
                    signal.notified().await;
                    yield Err(io::Error::from(io::ErrorKind::ConnectionReset));
                };
                Range::parse(Some("bytes=0-"), BLOCK).unwrap().response(
                    BLOCK,
                    "audio/wav",
                    Body::from_stream(stream),
                )
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let downloads = &core.media.downloads;
    let source = Remote::from_track(&url, "fixture", true, &Value::Null);
    let key = (source.key.clone(), 0, 0);
    let permit = downloads.try_reserve().unwrap();
    let Piece::Bytes(warm) = stream::request_block(&core, &source, key.clone(), permit)
        .await
        .unwrap()
    else {
        unreachable!()
    };
    let mut listener = downloads.current(&key).unwrap();
    drop(warm);
    assert_eq!(listener.read(0, 2).await.unwrap(), "ab");
    finish.notify_one();
    assert!(timeout(Duration::from_secs(3), listener.complete())
        .await
        .unwrap()
        .is_none());
    assert!(downloads.backoff.pending(&key, None).is_some());
    assert_eq!(core.media_stats()["activeTransfers"], 0);
    assert_eq!(core.media.cache.stats(GIB).await.unwrap()["usedBytes"], 0);
    server.abort();
}

#[tokio::test]
async fn a_seek_reclaims_an_abandoned_header_request_if_all_slots_are_taken() {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let raw = format!("http://{}/slow.mp3", socket.local_addr().unwrap());
    let downloads = &core.media.downloads;
    let mut occupied = Vec::new();
    for _ in 1..TRANSFERS {
        occupied.push(downloads.reserve().await);
    }
    assert!(downloads.try_reserve().is_none());
    let source = Remote::from_track(&raw, "fixture", true, &Value::Null);
    let owner = core.clone();
    let request = tokio::spawn(async move { stream::piece(&owner, &source, 0, 0, None).await });
    let (_socket, _) = timeout(Duration::from_secs(3), socket.accept())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(core.media_stats()["activeTransfers"], TRANSFERS);
    assert_eq!(core.media_stats()["activeDownloadBufferBytes"], 0);
    request.abort();
    assert!(matches!(request.await, Err(e) if e.is_cancelled()));
    let seeker = timeout(HANDOFF, downloads.reserve()).await.unwrap();
    drop((occupied, seeker));
    assert_eq!(core.media_stats()["activeTransfers"], 0);
    assert_eq!(
        core.diagnostics("diagnostics:list", &Value::Null).unwrap(),
        json!([])
    );
}

// A stalled response should cost roughly the received prefix. A memory warning
// should reclaim abandoned probes immediately, leaving active readers intact.
#[tokio::test]
async fn pressure_reclaims_stalled_probes_without_interrupting_a_live_reader() {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/sample.wav", listener.local_addr().unwrap());
    let app = Router::new().route(
        "/sample.wav",
        get(|| async {
            let stream = async_stream::stream! {
                yield Ok::<_,io::Error>(b"ab".as_slice());
                std::future::pending::<()>().await;
            };
            Range::parse(Some("bytes=0-"), BLOCK).unwrap().response(
                BLOCK,
                "audio/wav",
                Body::from_stream(stream),
            )
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let downloads = &core.media.downloads;
    let capacity = downloads.permits.available_permits();
    let mut readers = Vec::new();
    for i in 0..4 {
        let source = Remote::from_track(&url, &i.to_string(), true, &Value::Null);
        let Piece::Bytes(mut reader) = stream::piece(&core, &source, 0, 0, None).await.unwrap()
        else {
            unreachable!()
        };
        assert_eq!(reader.read(0, 2).await.unwrap(), "ab");
        readers.push(reader);
    }
    let stats = core.media_stats();
    let reserved = stats["activeDownloadBufferBytes"].as_u64().unwrap();
    assert_eq!(stats["activeDownloads"], 4);
    assert_eq!(
        stats["activeDownloadBufferByteLimit"],
        BLOCK * TRANSFERS as u64
    );
    assert_eq!(downloads.permits.available_permits() + 4, capacity);
    let mut playing = readers.pop().unwrap();
    drop(readers);
    let start = tokio::time::Instant::now();
    core.handle_memory_pressure();
    timeout(Duration::from_secs(2), async {
        while downloads.permits.available_permits() != capacity - 1 {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    let elapsed = start.elapsed();
    eprintln!("four stalled blocks, two bytes each: {reserved} bytes reserved, released three in {elapsed:?}");
    assert!(reserved <= 4 * 32 * 1024);
    assert!(elapsed < HANDOFF);
    assert_eq!(playing.read(0, 2).await.unwrap(), "ab");
    drop(playing);
    timeout(HANDOFF, async {
        while downloads.permits.available_permits() != capacity {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(core.media_stats()["activeDownloadBufferBytes"], 0);
    assert_eq!(core.media.cache.stats(GIB).await.unwrap()["usedBytes"], 0);
    assert_eq!(
        core.diagnostics("diagnostics:list", &Value::Null).unwrap(),
        json!([])
    );
    server.abort();
}

// Exercise real loopback clients, keeping their sockets open after the
// player retires the routes. Waiting on the raw semaphore observes slot
// release without triggering the demand-based reclaim in reserve().
#[tokio::test]
async fn retiring_native_tracks_releases_stalled_buffers_without_a_probe_wait() {
    const PREFIX: usize = 600 * 1024;
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/track.wav", socket.local_addr().unwrap());
    let app = Router::new().route(
        "/track.wav",
        get(|| async {
            let stream = async_stream::stream! {
                yield Ok::<_,io::Error>(vec![42; PREFIX]);
                std::future::pending::<()>().await;
            };
            Range::parse(Some("bytes=0-"), BLOCK).unwrap().response(
                BLOCK,
                "audio/wav",
                Body::from_stream(stream),
            )
        }),
    );
    let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    let mut leases = Vec::new();
    let mut clients = Vec::new();
    for i in 0..4 {
        let (route, lease) = core.native_route(
            &format!("{url}?track={i}"),
            Some("fixture"),
            true,
            &Value::Null,
        );
        let mut body = core.http.get(route).send().await.unwrap();
        assert_eq!(body.status(), StatusCode::OK);
        let mut read = 0;
        while read < PREFIX {
            let chunk = body.chunk().await.unwrap().unwrap();
            read += chunk.len();
        }
        assert_eq!(read, PREFIX);
        leases.push(lease);
        clients.push(body);
    }
    let downloads = &core.media.downloads;
    let (active, reserved, _, _) = downloads.stats();
    assert_eq!(active, 4);
    let start = tokio::time::Instant::now();
    drop(leases);
    let permits = timeout(
        Duration::from_secs(3),
        downloads
            .permits
            .clone()
            .acquire_many_owned(TRANSFERS as u32),
    )
    .await
    .unwrap()
    .unwrap();
    let elapsed = start.elapsed();
    drop(permits);
    eprintln!("four stalled native tracks at {PREFIX} bytes each: {reserved} bytes reserved, released in {elapsed:?}");
    assert_eq!(downloads.stats(), (0, 0, 0, TRANSFERS));
    assert_eq!(core.media.cache.stats(GIB).await.unwrap()["usedBytes"], 0);
    assert_eq!(
        core.diagnostics("diagnostics:list", &Value::Null).unwrap(),
        json!([])
    );
    assert!(elapsed < HANDOFF);
    assert!(reserved <= 4 * (PREFIX + 256 * 1024));
    server.abort();
}

async fn serve_track(core: &Core, app: Router) -> (String, tokio::task::JoinHandle<()>) {
    let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let raw = format!("http://{}/track.mp3", socket.local_addr().unwrap());
    let url = core.remote_url(&raw, None, "fixture", true);
    let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    (url, server)
}

#[tokio::test]
async fn an_upstream_login_page_never_becomes_a_complete_track_and_retry_refetches() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let served = Arc::new(AtomicBool::new(false));
    let app = Router::new().route(
        "/track.mp3",
        get(move || {
            let first = !served.swap(true, Ordering::SeqCst);
            async move {
                if first {
                    return axum::response::Html("login").into_response();
                }
                ([("content-type", "application/octet-stream")], "track").into_response()
            }
        }),
    );
    let (url, server) = serve_track(&core, app).await;
    let read = || core.http.get(&url).header(header::RANGE, "bytes=0-").send();
    let first = read().await.unwrap();
    let status = first.status();
    first.bytes().await.unwrap();
    assert_eq!(core.media.cache.stats(GIB).await.unwrap()["usedBytes"], 0);
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    let retry = read().await.unwrap();
    assert_eq!(retry.headers()[header::CONTENT_TYPE], "audio/mpeg");
    assert_eq!(retry.bytes().await.unwrap(), "track");
    assert_eq!(core.media.cache.stats(GIB).await.unwrap()["usedBytes"], 5);
    server.abort();
}

async fn read_footer(total: u64, probe: bool, range: &str, slots: u32) -> (Bytes, u64) {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let starts = Arc::new(AtomicU64::new(0));
    let count = starts.clone();
    let app = Router::new().route(
        "/track.mp3",
        get(move |headers: HeaderMap| async move {
            let span = Range::parse(headers[header::RANGE].to_str().ok(), total).unwrap();
            let body = if span.start == 0 {
                count.fetch_add(1, Ordering::Relaxed);
                Body::from_stream(async_stream::stream! {
                    yield Ok::<_, io::Error>(b"a".as_slice());
                    std::future::pending::<()>().await;
                })
            } else {
                assert_eq!(span.start, total - 4);
                if slots > 1 {
                    sleep(HANDOFF * 2).await;
                }
                Body::from("tail")
            };
            span.response(total, "audio/mpeg", body)
        }),
    );
    let (url, server) = serve_track(&core, app).await;
    let _busy = core
        .media
        .downloads
        .permits
        .clone()
        .acquire_many_owned(TRANSFERS as u32 - slots)
        .await
        .unwrap();
    let read = |span: &str| core.http.get(&url).header(header::RANGE, span).send();
    if probe {
        assert_eq!(read("bytes=0-0").await.unwrap().bytes().await.unwrap(), "a");
    }
    let bytes = timeout(Duration::from_secs(3), async {
        let response = read(range).await.unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        response.bytes().await.unwrap()
    })
    .await
    .expect("footer blocked by its own intro reader");
    if slots > 1 {
        assert_eq!(read("bytes=0-0").await.unwrap().bytes().await.unwrap(), "a");
        assert_eq!(starts.load(Ordering::Relaxed), 1, "restarted the intro");
    }
    server.abort();
    let used = core.media.cache.stats(GIB).await.unwrap()["usedBytes"]
        .as_u64()
        .unwrap();
    (bytes, used)
}

#[tokio::test]
async fn a_cold_suffix_read_releases_the_probe_before_waiting_for_the_last_slot() {
    let (bytes, used) = read_footer(BLOCK + 4, false, "bytes=-3", 1).await;
    assert_eq!(bytes, "ail");
    assert_eq!(used, 4);
}

#[tokio::test]
async fn a_slow_cold_suffix_preserves_the_intro_with_a_spare_slot() {
    let (bytes, used) = read_footer(BLOCK + 4, false, "bytes=-3", 2).await;
    assert_eq!(bytes, "ail");
    assert_eq!(used, 4);
}

#[cfg(any(target_os = "ios", target_os = "macos"))]
#[tokio::test]
async fn an_absolute_footer_does_not_hold_the_intro_while_waiting_for_its_slot() {
    const TOTAL: u64 = 17 * BLOCK;
    let range = format!("bytes={}-", TOTAL - 4);
    let (bytes, used) = read_footer(TOTAL, true, &range, 1).await;
    assert_eq!(bytes, "tail");
    assert_eq!(used, 0);
}

#[tokio::test]
async fn a_capped_range_can_be_short_but_must_not_replay_the_wrong_offset() {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let app = Router::new().route(
        "/track.mp3",
        get(|headers: HeaderMap| async move {
            let request = Range::parse(headers[header::RANGE].to_str().ok(), 10).unwrap();
            // The server caps each reply at two bytes. Its last seek incorrectly
            // returns the initial probe again instead of bytes 8-9.
            let start = if request.start == 4 { 4 } else { 0 };
            let bytes = &b"0123456789"[start as usize..start as usize + 2];
            Range {
                start,
                end: start + 1,
                partial: true,
            }
            .response(10, "audio/mpeg", Body::from(bytes))
        }),
    );
    let (url, server) = serve_track(&core, app).await;
    let read = |range: &str| core.http.get(&url).header(header::RANGE, range).send();
    let short = read("bytes=4-7").await.unwrap();
    assert_eq!(short.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(short.headers()[header::CONTENT_RANGE], "bytes 4-5/10");
    assert_eq!(short.bytes().await.unwrap(), "45");
    let wrong = read("bytes=8-9").await.unwrap();
    assert_eq!(wrong.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(core.media.cache.stats(GIB).await.unwrap()["usedBytes"], 0);
    server.abort();
}

#[tokio::test]
async fn streamed_responses_require_media_and_correct_offsets_even_with_unknown_lengths() {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let app = Router::new().route(
        "/{mode}/track.mp3",
        get(
            |Route(mode): Route<String>, headers: HeaderMap| async move {
                let retry = headers[header::RANGE] == "bytes=8-9";
                let (status, mime, span, bytes) = match mode.as_str() {
                    "plain" => (200, "audio/mpeg", None, "stream"),
                    "login" => (200, "text/html; charset=UTF-8", None, "login"),
                    "short" => (206, "audio/mpeg", Some("bytes 8-8/*"), "8"),
                    "wrong" => (206, "audio/mpeg", Some("bytes 0-1/*"), "01"),
                    "missing" => (206, "audio/mpeg", None, "01"),
                    "double" => (206, "audio/mpeg", Some("bytes 0-9/10"), "23456789AB"),
                    "overrun" => (206, "audio/mpeg", Some("bytes 8-10/*"), "890"),
                    "extra" => (206, "audio/mpeg", Some("bytes 8-9/*"), "89X"),
                    "truncated" => (206, "audio/mpeg", Some("bytes 8-9/*"), "8"),
                    "retry" if retry => (200, "application/problem+json", None, "{}"),
                    _ => (206, "audio/mpeg", Some("bytes 0-1/10"), "01"),
                };
                let mut response = Response::builder()
                    .status(status)
                    .header(header::CONTENT_TYPE, mime);
                if let Some(span) = span {
                    response = response.header(header::CONTENT_RANGE, span);
                }
                if mode == "double" {
                    response = response.header(header::CONTENT_RANGE, "bytes 2-11/12");
                }
                if mode == "short" {
                    response = response.header(header::CONTENT_LENGTH, "1");
                }
                response
                    .body(Body::from_stream(futures_util::stream::once(async move {
                        Ok::<_, io::Error>(bytes)
                    })))
                    .unwrap()
            },
        ),
    );
    let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let base = format!("http://{}", socket.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    let url =
        |mode: &str| core.remote_url(&format!("{base}/{mode}/track.mp3"), None, "fixture", true);
    let read = |mode: &str| {
        core.http
            .get(url(mode))
            .header(header::RANGE, "bytes=8-9")
            .send()
    };
    for (mode, status, body) in [
        ("plain", 200, "stream"),
        ("short", 206, "8"),
        ("login", 502, ""),
        ("retry", 502, ""),
        ("wrong", 502, ""),
        ("missing", 502, ""),
        ("double", 502, ""),
        ("overrun", 502, ""),
        ("extra", 206, "89"),
    ] {
        let response = read(mode).await.unwrap();
        assert_eq!(response.status(), status, "{mode}");
        assert_eq!(response.text().await.unwrap(), body, "{mode}");
    }
    let truncated = async { read("truncated").await?.bytes().await };
    assert!(truncated.await.is_err());
    for (mode, status) in [
        ("short", 206),
        ("login", 502),
        ("wrong", 502),
        ("missing", 502),
    ] {
        let response = core
            .http
            .head(url(mode))
            .header(header::RANGE, "bytes=8-9")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), status, "HEAD {mode}");
    }
    assert_eq!(core.media.cache.stats(GIB).await.unwrap()["usedBytes"], 0);
    server.abort();
}

#[tokio::test]
async fn head_preserves_unknown_lengths_and_distinguishes_empty_files() {
    use axum::extract::Path as Route;
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let app = Router::new().route(
        "/{mode}/track.pcm",
        get(
            |Route(mode): Route<String>, headers: HeaderMap| async move {
                let mut response =
                    Response::builder().header(header::CONTENT_TYPE, "audio/L16;rate=8000");
                let len = if mode.contains("empty") {
                    0
                } else if headers.contains_key(header::RANGE) {
                    let span = Range::parse(headers[header::RANGE].to_str().ok(), 16).unwrap();
                    response = response.status(206).header(
                        header::CONTENT_RANGE,
                        format!("bytes {}-{}/16", span.start, span.end),
                    );
                    span.end - span.start + 1
                } else {
                    16
                };
                if mode.starts_with("fixed") {
                    response = response.header(header::CONTENT_LENGTH, len);
                }
                response
                    .body(Body::from_stream(futures_util::stream::once(async move {
                        Ok::<_, io::Error>(vec![0; len as usize])
                    })))
                    .unwrap()
            },
        ),
    );
    let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let base = format!("http://{}", socket.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    for mode in ["stream", "fixed", "stream-empty", "fixed-empty"] {
        let raw = format!("{base}/{mode}/track.pcm");
        let web = core.remote_url(&raw, None, "fixture", true);
        let (native, _lease) = core.native_route(&raw, Some("fixture"), true, &Value::Null);
        let empty = mode.contains("empty");
        let fixed = mode.starts_with("fixed");
        for url in [&web, &native] {
            let response = core.http.head(url).send().await.unwrap();
            assert_eq!(response.status(), 200);
            assert_eq!(
                response
                    .headers()
                    .get(header::CONTENT_LENGTH)
                    .map(|v| v.to_str().unwrap()),
                fixed.then_some(if empty { "0" } else { "16" }),
                "{mode}"
            );
            assert!(response.bytes().await.unwrap().is_empty());
            if !empty {
                let partial = core
                    .http
                    .head(url)
                    .header(header::RANGE, "bytes=4-7")
                    .send()
                    .await
                    .unwrap();
                assert_eq!(partial.status(), 206);
                assert_eq!(partial.headers()[header::CONTENT_RANGE], "bytes 4-7/16");
                assert_eq!(
                    partial
                        .headers()
                        .get(header::CONTENT_LENGTH)
                        .map(|v| v.to_str().unwrap()),
                    fixed.then_some("4"),
                    "{mode}"
                );
                assert!(partial.bytes().await.unwrap().is_empty());
            }
        }
        let data = core
            .http
            .get(&web)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        assert_eq!(data.len(), if empty { 0 } else { 16 });
        if !empty {
            for url in [&web, &native] {
                let cached = core.http.head(url).send().await.unwrap();
                assert_eq!(cached.headers()[header::CONTENT_LENGTH], "16");
            }
        }
    }
    server.abort();
}

#[tokio::test]
async fn only_an_unsatisfied_zero_length_probe_replays_a_plain_get() {
    let temp = tempfile::tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let log = calls.clone();
    let app = Router::new().route(
        "/{mode}/track.wav",
        get(move |Route(mode): Route<String>, headers: HeaderMap| {
            let ranged = headers.contains_key(header::RANGE);
            log.lock().unwrap().push(ranged);
            async move {
                if !ranged {
                    return if mode == "gone" {
                        StatusCode::NOT_FOUND.into_response()
                    } else {
                        ([(header::CONTENT_TYPE, "audio/wav")], "").into_response()
                    };
                }
                match mode.as_str() {
                    "other" => invalid_range(8),
                    "missing" => StatusCode::RANGE_NOT_SATISFIABLE.into_response(),
                    "busy" => StatusCode::SERVICE_UNAVAILABLE.into_response(),
                    "duplicate" => {
                        let mut response = invalid_range(0);
                        response.headers_mut().append(
                            header::CONTENT_RANGE,
                            header::HeaderValue::from_static("bytes */0"),
                        );
                        response
                    }
                    _ => invalid_range(0),
                }
            }
        }),
    );
    let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let base = format!("http://{}", socket.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    for (mode, range, status, expected) in [
        ("empty", None, 200, &[true, false][..]),
        ("gone", None, 404, &[true, false]),
        ("empty", Some("bytes=0-"), 416, &[true]),
        ("other", None, 416, &[true]),
        ("missing", None, 416, &[true]),
        ("duplicate", None, 416, &[true]),
        ("busy", None, 503, &[true]),
    ] {
        let raw = format!("{base}/{mode}/track.wav");
        let mut request = core.http.get(core.remote_url(&raw, None, "fixture", true));
        if let Some(range) = range {
            request = request.header(header::RANGE, range);
        }
        let response = request.send().await.unwrap();
        assert_eq!(response.status(), status, "{mode} {range:?}");
        assert!(response.bytes().await.unwrap().is_empty());
        assert_eq!(
            std::mem::take(&mut *calls.lock().unwrap()),
            expected,
            "{mode}"
        );
    }
    assert_eq!(core.media.cache.stats(GIB).await.unwrap()["usedBytes"], 0);
    server.abort();
}
