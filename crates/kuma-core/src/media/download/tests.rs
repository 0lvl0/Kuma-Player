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
