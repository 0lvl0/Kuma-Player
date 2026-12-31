use super::*;
use crate::{library, media::NativeRoute};
use axum::http::header;
use serde_json::json;
use std::time::Duration;
use tempfile::TempDir;

// Synthetic 417 Hz tone. Rebuild with FFmpeg's native Vorbis encoder:
// ffmpeg -f lavfi -i sine=frequency=417:sample_rate=44100:duration=2.37 \
//   -ac 2 -c:a vorbis -strict experimental -flags:a +bitexact -fflags +bitexact \
//   -map_metadata -1 tone.ogg
const TONE: &[u8] = include_bytes!("tone.ogg");

struct Local {
    core: Arc<Core>,
    url: String,
    web: String,
    track: Value,
    lease: NativeRoute,
    _tmp: TempDir,
}

impl Local {
    async fn new(bytes: &[u8]) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let core = Core::open(tmp.path().join("state")).unwrap();
        core.start_media().await.unwrap();
        let dir = tmp.path().canonicalize().unwrap().join("music");
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("track.OGG");
        std::fs::write(&file, bytes).unwrap();
        library::allow_scan(&core, &dir).unwrap();
        let scan = core
            .dispatch(
                "library:scan",
                json!({"rootPath":dir, "workDirectoryDepth":0}),
            )
            .await
            .unwrap();
        // A Windows canonical path has a verbatim prefix absent from playback keys.
        let file = std::path::Path::new(scan["rootPath"].as_str().unwrap()).join("track.OGG");
        let web = core.media.local(&file);
        let track = json!({"workId":scan["works"][0]["id"],"relativePath":"track.OGG","url":web,"type":"audio"});
        let (url, lease) = core.native_route(file.to_str().unwrap(), None, true, &track);
        Self {
            core,
            url,
            web,
            track,
            lease,
            _tmp: tmp,
        }
    }
}

async fn get(core: &Core, url: &str, range: &str) -> reqwest::Response {
    core.http
        .get(url)
        .timeout(Duration::from_secs(10))
        .header(header::RANGE, range)
        .send()
        .await
        .unwrap()
}

async fn verify_ranges(core: &Core, url: &str, whole: &[u8]) {
    let total = whole.len();
    for (start, end) in [
        (0, 1),
        (7, 66),
        (43, 44),
        (44, 47),
        (110_019, 114_123),
        (total / 2 + 31, total / 2 + 2575),
        (total - 4125, total - 31),
        (total - 7, total - 1),
    ] {
        let response = get(core, url, &format!("bytes={start}-{end}")).await;
        assert_eq!(response.status(), 206, "range {start}-{end}");
        assert_eq!(
            response.headers()[header::CONTENT_RANGE],
            format!("bytes {start}-{end}/{total}")
        );
        let bytes = response.bytes().await.unwrap();
        assert_eq!(bytes.len(), end - start + 1);
        let mismatch = bytes
            .iter()
            .zip(&whole[start..=end])
            .position(|(left, right)| left != right);
        assert_eq!(mismatch, None, "range {start}-{end}");
    }
}

#[tokio::test]
async fn native_wav_header_and_unaligned_ranges_match_sequential_decode() {
    let p = Local::new(TONE).await;
    assert!(p.url.ends_with("/file.wav"));
    assert!(p.web.ends_with("/file.OGG"));
    assert_eq!(
        p.core
            .http
            .get(&p.web)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
            .as_ref(),
        TONE
    );
    let size = 44 + 104_576 * 4;
    let head = p.core.http.head(&p.url).send().await.unwrap();
    assert_eq!(head.status(), 200);
    assert_eq!(head.headers()[header::CONTENT_TYPE], "audio/wav");
    assert_eq!(head.headers()[header::CONTENT_LENGTH], size.to_string());
    let response = p.core.http.get(&p.url).send().await.unwrap();
    assert_eq!(response.status(), 200);
    let bytes = response.bytes().await.unwrap();
    assert_eq!(bytes.len(), size);
    assert_eq!(&bytes[..4], b"RIFF");
    assert_eq!(&bytes[8..16], b"WAVEfmt ");
    assert_eq!(&bytes[24..28], &44100u32.to_le_bytes());
    assert_eq!(&bytes[40..44], &(size as u32 - 44).to_le_bytes());
    assert!(bytes[44..].iter().any(|byte| *byte != 0));
    verify_ranges(&p.core, &p.url, &bytes).await;
    let tail = get(&p.core, &p.url, "bytes=-19").await;
    assert_eq!(tail.bytes().await.unwrap().as_ref(), &bytes[size - 19..]);
    assert_eq!(get(&p.core, &p.url, "bytes=90000000-").await.status(), 416);
    assert_eq!(p.lease.decoder_failure(), None);
    drop(p.lease);
    assert_eq!(get(&p.core, &p.url, "bytes=0-1").await.status(), 404);
}

// Extend the complete middle page of the synthetic fixture. Each repeat has
// 44 packets of 1024 frames. Only Ogg page sequence, granule and CRC change.
// This creates a large seekable file without checking in megabytes of data.
fn repeated(repeats: u32) -> Vec<u8> {
    fn append(dest: &mut Vec<u8>, original: &[u8], index: u32) {
        let mut page = original.to_vec();
        let samples =
            u64::from_le_bytes(page[6..14].try_into().unwrap()) + u64::from(index) * 45_056;
        let seq = u32::from_le_bytes(page[18..22].try_into().unwrap()) + index;
        page[6..14].copy_from_slice(&samples.to_le_bytes());
        page[18..22].copy_from_slice(&seq.to_le_bytes());
        page[22..26].fill(0);
        let mut crc = 0u32;
        for &b in &page {
            crc ^= u32::from(b) << 24;
            for _ in 0..8 {
                crc = (crc << 1) ^ if crc >> 31 == 0 { 0 } else { 0x04c11db7 };
            }
        }
        page[22..26].copy_from_slice(&crc.to_le_bytes());
        dest.extend_from_slice(&page);
    }
    let mut result = TONE[..10_681].to_vec();
    for i in 1..=repeats {
        append(&mut result, &TONE[7_095..10_681], i);
    }
    append(&mut result, &TONE[10_681..], repeats);
    result
}

async fn site(app: axum::Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, server)
}

#[tokio::test]
async fn cold_seek_on_a_long_online_track_uses_bounded_ranges_and_cached_intro() {
    use crate::media::cache::BLOCK;
    use axum::{http::HeaderMap, routing::get as route, Router};
    let p = Local::new(TONE).await;
    let reference = p
        .core
        .http
        .get(&p.url)
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    const REPEATS: u32 = 2000;
    let file = Bytes::from(repeated(REPEATS));
    let compressed = file.len() as u64;
    let length = 44 + (104_576u64 + REPEATS as u64 * 45_056) * 4;
    let calls = Arc::new(Mutex::new(Vec::new()));
    let trace = calls.clone();
    let app = Router::new().route(
        "/audio",
        route(move |headers: HeaderMap| {
            let trace = trace.clone();
            let file = file.clone();
            async move {
                let span = Range::parse(Some(headers[header::RANGE].to_str().unwrap()), compressed)
                    .unwrap();
                trace.lock().unwrap().push((span.start, span.end));
                tokio::time::sleep(Duration::from_millis(650)).await;
                let body = file.slice(span.start as usize..=span.end as usize);
                span.response(compressed, "audio/ogg", Body::from(body))
            }
        }),
    );
    let (base, server) = site(app).await;
    let original = format!("{base}/audio");
    let track = json!({"relativePath":"folder/song.ogg","type":"audio","workId":"fixture"});
    let web = p
        .core
        .media
        .named_remote(&original, None, "fixture", true, &track);
    let prefetch = p
        .core
        .dispatch(
            "mediaCache:prefetchAudio",
            json!({"url":web, "workId":"fixture", "type":"audio"}),
        )
        .await
        .unwrap();
    assert_eq!(prefetch["status"], "ready");
    let (url, lease) = p
        .core
        .native_route(&original, Some("fixture"), true, &track);
    assert!(url.ends_with("/file.wav"));
    let (probe, concurrent) = tokio::join!(
        get(&p.core, &url, "bytes=0-1"),
        get(&p.core, &url, "bytes=1-4")
    );
    assert_eq!(concurrent.status(), 206);
    assert_eq!(
        probe.headers()[header::CONTENT_RANGE],
        format!("bytes 0-1/{length}")
    );
    assert_eq!(probe.bytes().await.unwrap().as_ref(), b"RI");
    let copy = 1600;
    let offset = 44 + 48_131 * 4 + 1;
    let late = offset + copy * 45_056 * 4;
    let got = get(&p.core, &url, &format!("bytes={late}-{}", late + 2142)).await;
    assert_eq!(got.status(), 206);
    assert_eq!(
        got.bytes().await.unwrap().as_ref(),
        &reference[offset..offset + 2143]
    );
    let requests = calls.lock().unwrap().len();
    let nearby = get(
        &p.core,
        &url,
        &format!("bytes={}-{}", late + 99, late + 415),
    )
    .await;
    assert_eq!(nearby.status(), 206);
    assert_eq!(
        nearby.bytes().await.unwrap().as_ref(),
        &reference[offset + 99..=offset + 415]
    );
    assert_eq!(calls.lock().unwrap().len(), requests);
    let footer = get(&p.core, &url, "bytes=-21").await;
    assert_eq!(footer.status(), 206);
    assert_eq!(
        footer.bytes().await.unwrap().as_ref(),
        &reference[reference.len() - 21..]
    );
    let calls = calls.lock().unwrap();
    assert_eq!(calls.len(), 3, "intro, footer, target: {calls:?}");
    assert_eq!(calls.iter().filter(|(start, _)| *start == 0).count(), 1);
    assert_eq!(
        calls
            .iter()
            .filter(|(_, end)| *end == compressed - 1)
            .count(),
        1
    );
    assert_eq!(
        calls.iter().collect::<std::collections::HashSet<_>>().len(),
        calls.len()
    );
    assert_eq!(calls[0], (0, BLOCK - 1));
    assert!(calls[1..].iter().all(|(s, e)| e - s < 128 * 1024));
    assert!(calls.iter().map(|(s, e)| e - s + 1).sum::<u64>() < compressed);
    assert_eq!(lease.decoder_failure(), None);
    server.abort();
}

#[tokio::test]
async fn upstream_failure_after_wav_headers_keeps_the_remote_status() {
    use crate::media::cache::BLOCK;
    use axum::{http::HeaderMap, routing::get as route, Router};
    let p = Local::new(TONE).await;
    let file = Bytes::from(repeated(700));
    let total = file.len() as u64;
    let app = Router::new().route(
        "/audio.ogg",
        route(move |headers: HeaderMap| {
            let file = file.clone();
            async move {
                let span =
                    Range::parse(Some(headers[header::RANGE].to_str().unwrap()), total).unwrap();
                // Allow the header, footer and seek probes, then interrupt
                // the sequential read at the second compressed block.
                if span.start == BLOCK {
                    return StatusCode::SERVICE_UNAVAILABLE.into_response();
                }
                let body = file.slice(span.start as usize..=span.end as usize);
                span.response(total, "audio/ogg", Body::from(body))
            }
        }),
    );
    let (base, server) = site(app).await;
    let (url, lease) = p.core.native_route(
        &format!("{base}/audio.ogg"),
        Some("fixture"),
        true,
        &Value::Null,
    );
    assert_eq!(get(&p.core, &url, "bytes=0-1").await.status(), 206);
    let start = 44 + 550 * 45_056 * 4;
    let mut response = get(&p.core, &url, &format!("bytes={start}-")).await;
    assert_eq!(response.status(), 206);
    assert!(!response.chunk().await.unwrap().unwrap().is_empty());
    while let Ok(chunk) = response.chunk().await {
        assert!(chunk.is_some(), "expected an interrupted stream");
    }
    assert_eq!(lease.decoder_failure(), Some("network"));
    let log = p
        .core
        .diagnostics("diagnostics:list", &Value::Null)
        .unwrap();
    assert_eq!(log[0]["kind"], "upstream");
    assert_eq!(log[0]["code"], 503);
    assert_eq!(log[0]["count"], 1);
    server.abort();
}

#[tokio::test]
async fn rejects_non_vorbis_truncation_and_chained_streams_without_a_retry() {
    let mut opus = TONE.to_vec();
    opus[28..36].copy_from_slice(b"OpusHead");
    let mut chained = TONE.to_vec();
    chained.extend_from_slice(TONE);
    chained[TONE.len() + 10_681 + 14] = 1;
    for (content, status, error) in [
        (&opus[..], 415, "unsupported"),
        (&TONE[..TONE.len() - 5], 422, "decode"),
        (&chained[..], 415, "unsupported"),
    ] {
        let p = Local::new(content).await;
        let response = get(&p.core, &p.url, "bytes=0-1").await;
        assert_eq!(response.status(), status);
        assert_eq!(p.lease.decoder_failure(), Some(error));
    }
}

#[tokio::test]
async fn online_errors_keep_categories_and_release_inflight_reads_on_skip() {
    use axum::{routing::get as route, Router};
    use tokio::sync::Notify;
    let p = Local::new(TONE).await;
    let opened = Arc::new(Notify::new());
    let signal = opened.clone();
    let app = Router::new()
        .route("/forbidden.ogg", route(|| async { StatusCode::FORBIDDEN }))
        .route(
            "/unauthorized.ogg",
            route(|| async { StatusCode::UNAUTHORIZED }),
        )
        .route(
            "/busy.ogg",
            route(|| async { StatusCode::SERVICE_UNAVAILABLE }),
        )
        .route(
            "/limit.ogg",
            route(|| async { StatusCode::TOO_MANY_REQUESTS }),
        )
        .route("/bad.ogg", route(|| async { StatusCode::BAD_GATEWAY }))
        .route(
            "/plain.ogg",
            route(|| async { vec![0u8; 2 * 1024 * 1024 + 1] }),
        )
        .route(
            "/wait.ogg",
            route(move || async move {
                signal.notify_one();
                std::future::pending::<String>().await
            }),
        );
    let (base, server) = site(app).await;
    for (path, status, code) in [
        ("bad", 502, "network"),
        ("busy", 503, "network"),
        ("limit", 429, "network"),
        ("missing", 404, "network"),
        ("unauthorized", 401, "permission"),
        ("forbidden", 403, "permission"),
        ("plain", 415, "unsupported"),
    ] {
        let (url, lease) = p.core.native_route(
            &format!("{base}/{path}.ogg"),
            Some("fixture"),
            true,
            &Value::Null,
        );
        assert_eq!(get(&p.core, &url, "bytes=0-1").await.status(), status);
        assert_eq!(lease.decoder_failure(), Some(code));
        let log = p
            .core
            .diagnostics("diagnostics:list", &Value::Null)
            .unwrap();
        assert_eq!(
            log[0]["kind"],
            if path == "plain" {
                "gateway"
            } else {
                "upstream"
            }
        );
        assert_eq!(log[0]["code"], status);
        assert_eq!(log[0]["count"], 1);
    }
    let (url, lease) = p.core.native_route(
        &format!("{base}/wait.ogg"),
        Some("fixture"),
        true,
        &Value::Null,
    );
    let task = tokio::spawn(p.core.http.get(&url).send());
    tokio::time::timeout(Duration::from_secs(3), opened.notified())
        .await
        .unwrap();
    drop(lease);
    let response = tokio::time::timeout(Duration::from_secs(1), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(response.status(), 410);
    server.abort();
}

#[tokio::test]
async fn mono_and_trimmed_last_packet_preserve_exact_sample_count() {
    // Synthetic 412 Hz mono sine encoded with libsndfile's Vorbis encoder.
    let p = Local::new(include_bytes!("mono.ogg")).await;
    let response = p.core.http.get(&p.url).send().await.unwrap();
    assert_eq!(response.status(), 200);
    let wav = response.bytes().await.unwrap();
    assert_eq!(wav.len(), 44 + 72_544 * 2);
    assert_eq!(&wav[22..24], &1u16.to_le_bytes());
    assert_eq!(&wav[24..28], &22050u32.to_le_bytes());
    verify_ranges(&p.core, &p.url, &wav).await;
}

#[tokio::test]
async fn opaque_errors_are_corrected_only_for_the_current_route_and_grant() {
    let mut invalid = TONE.to_vec();
    invalid[28..36].copy_from_slice(b"OpusHead");
    let p = Local::new(&invalid).await;
    let mut engine = crate::playback::Engine::default();
    let mut previous = None;
    for (revision, transport, expected) in [
        (1, "network", "unsupported"),
        (2, "other", "unsupported"),
        (3, "network", "permission"),
    ] {
        let load = engine
            .apply(
                &p.core,
                json!({"op":"set","revision":revision,
            "index":0,"repeatMode":"off","tracks":[p.track],"volume":0.8,"autoplay":true}),
                true,
            )
            .await
            .unwrap();
        let cmd = load.commands.last().unwrap();
        assert_eq!(cmd["op"], "load");
        let url = cmd["url"].as_str().unwrap();
        assert!(url.ends_with("/file.wav"));
        let error = json!({"op":"event","payload":{"id":cmd["id"],"serial":cmd["serial"],
            "event":"error","code":transport,"positionMs":0}});
        if let Some(old) = previous.take() {
            let ignored = engine.apply(&p.core, old, true).await.unwrap();
            assert!(ignored.commands.is_empty() && ignored.state.is_none());
        }
        assert_eq!(get(&p.core, url, "bytes=0-1").await.status(), 415);
        if expected == "permission" {
            p.core
                .db
                .lock()
                .unwrap()
                .execute("UPDATE library_roots SET status='removed'", [])
                .unwrap();
            assert_eq!(get(&p.core, url, "bytes=0-1").await.status(), 403);
        }
        let response = engine.apply(&p.core, error.clone(), true).await.unwrap();
        let state = response.state.unwrap();
        assert_eq!(state["code"], expected);
        assert_eq!(
            state["phase"],
            if expected == "permission" {
                "error"
            } else {
                "web"
            }
        );
        assert_eq!(response.commands.len(), 1);
        assert_eq!(response.commands[0]["op"], "stop");
        assert_eq!(get(&p.core, url, "bytes=0-1").await.status(), 404);
        previous = Some(error);
    }
}

#[tokio::test]
async fn cached_header_requires_the_original_work_and_relative_path() {
    let p = Local::new(TONE).await;
    let renamed = p.url.replace("/file.wav", "/file.ogg");
    let probe = get(&p.core, &renamed, "bytes=0-3").await;
    assert_eq!(probe.bytes().await.unwrap().as_ref(), b"RIFF");
    assert_eq!(get(&p.core, &p.url, "bytes=0-1").await.status(), 206);
    p.core
        .db
        .lock()
        .unwrap()
        .execute("UPDATE media_files SET relative_path='replaced.ogg'", [])
        .unwrap();
    assert_eq!(get(&p.core, &p.url, "bytes=0-1").await.status(), 403);
    assert_eq!(p.lease.decoder_failure(), Some("permission"));
}

#[tokio::test]
async fn cancelling_a_shared_footer_probe_releases_both_decode_workers() {
    use crate::media::cache::BLOCK;
    use axum::{http::HeaderMap, routing::get as route, Router};
    use tokio::sync::Notify;
    let p = Local::new(TONE).await;
    let opened = Arc::new(Notify::new());
    let signal = opened.clone();
    let app = Router::new().route(
        "/seek.ogg",
        route(move |headers: HeaderMap| {
            let signal = signal.clone();
            async move {
                let span = Range::parse(Some(headers[header::RANGE].to_str().unwrap()), 4 * BLOCK)
                    .unwrap();
                if span.start != 0 {
                    signal.notify_one();
                    return std::future::pending::<Response>().await;
                }
                let mut bytes = vec![0; BLOCK as usize];
                bytes[..TONE.len()].copy_from_slice(TONE);
                span.response(4 * BLOCK, "audio/ogg", Body::from(bytes))
            }
        }),
    );
    let (base, server) = site(app).await;
    let (url, lease) = p.core.native_route(
        &format!("{base}/seek.ogg"),
        Some("fixture"),
        true,
        &Value::Null,
    );
    let Some(Source::Native(resource, _)) = p.core.media.lookup(&url) else {
        panic!()
    };
    let workers = resource.vorbis.unwrap().workers.clone();
    let first = tokio::spawn(p.core.http.get(&url).send());
    let second = tokio::spawn(p.core.http.get(&url).send());
    tokio::time::timeout(Duration::from_secs(3), async {
        opened.notified().await;
        while workers.available_permits() != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    drop(lease);
    tokio::time::timeout(Duration::from_secs(1), async {
        let _permits = workers.acquire_many(2).await.unwrap();
        assert_eq!(first.await.unwrap().unwrap().status(), 410);
        assert_eq!(second.await.unwrap().unwrap().status(), 410);
    })
    .await
    .unwrap();
    server.abort();
}

#[tokio::test]
async fn simultaneous_ogg_footer_probes_share_a_503_then_recover() {
    use axum::{http::HeaderMap, response::IntoResponse, routing::get as route, Router};
    use std::sync::atomic::AtomicUsize;
    let p = Local::new(TONE).await;
    let file = Bytes::from(repeated(700));
    let total = file.len() as u64;
    let attempts = Arc::new(AtomicUsize::new(0));
    let hits = attempts.clone();
    let online = Arc::new(AtomicBool::new(false));
    let available = online.clone();
    let joined = Arc::new(tokio::sync::Notify::new());
    let signal = joined.clone();
    let app = Router::new().route(
        "/seek.ogg",
        route(move |headers: HeaderMap| {
            let file = file.clone();
            let hits = hits.clone();
            let available = available.clone();
            let signal = signal.clone();
            async move {
                let span =
                    Range::parse(Some(headers[header::RANGE].to_str().unwrap()), total).unwrap();
                if span.start > 0 {
                    if hits.fetch_add(1, Ordering::SeqCst) == 0 {
                        signal.notified().await;
                    }
                    if !available.load(Ordering::SeqCst) {
                        return StatusCode::SERVICE_UNAVAILABLE.into_response();
                    }
                }
                let body = file.slice(span.start as usize..=span.end as usize);
                span.response(total, "audio/ogg", Body::from(body))
            }
        }),
    );
    let (base, server) = site(app).await;
    let (url, _lease) = p.core.native_route(
        &format!("{base}/seek.ogg"),
        Some("fixture"),
        true,
        &Value::Null,
    );
    let Some(Source::Native(resource, _)) = p.core.media.lookup(&url) else {
        unreachable!()
    };
    let session = resource.vorbis.unwrap();
    let overlap = async {
        while !session.windows.has_shared_probe() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        joined.notify_one();
    };
    let probe = || get(&p.core, &url, "bytes=0-1");
    let (a, b, ()) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(probe(), probe(), overlap)
    })
    .await
    .expect("both decoders should attach to the pending footer probe");
    assert_eq!(a.status(), 503);
    assert_eq!(b.status(), 503);
    let failed = attempts.load(Ordering::SeqCst);
    let log = p
        .core
        .diagnostics("diagnostics:list", &Value::Null)
        .unwrap();
    assert_eq!(log[0]["code"], 503);
    online.store(true, Ordering::SeqCst);
    let ok = probe().await;
    assert_eq!(ok.status(), 206);
    assert_eq!(ok.bytes().await.unwrap().as_ref(), b"RI");
    eprintln!(
        "two Ogg footer probes under 503: {failed} upstream attempts, {} after recovery",
        attempts.load(Ordering::SeqCst)
    );
    assert_eq!(failed, 1);
    assert_eq!(log[0]["count"], 1);
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    server.abort();
}
