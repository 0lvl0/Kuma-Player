//! A seek near the end of a cold block can otherwise spend several seconds
//! transferring a discarded prefix on a slow link. Serve just the requested
//! tail, then WebKit resumes at a block boundary. Never cache a partial block.
use super::*;

pub(super) struct Tail {
    start: u64,
    end: u64,
    total: u64,
    tag: String,
    // Hold only the key while waiting for a transfer slot. Otherwise the
    // abandoned first block can occupy the very slot its footer needs.
    intro: Option<download::Key>,
}

pub(super) async fn tail(
    core: &Core,
    key: &download::Key,
    first_request: Option<&str>,
) -> Option<Tail> {
    if !cfg!(any(target_os = "ios", target_os = "macos")) || key.1 == 0 {
        return None;
    }
    let range = first_request?;
    let start = range
        .strip_prefix("bytes=")?
        .trim()
        .split_once('-')?
        .0
        .parse::<u64>()
        .ok()?;
    if start % BLOCK < 3 * BLOCK / 4 || start / BLOCK != key.1 {
        return None;
    }
    // An in-flight first block already has authoritative response headers.
    // This also serves an initial probe into the WAV footer on a cold start.
    let intro_key = (key.0.clone(), 0, key.2);
    let intro = core.media.downloads.current(&intro_key);
    let info = match &intro {
        Some(reader) => reader.header.clone(),
        None => core.media.cache.info(key.0.clone()).await?,
    };
    if info.total <= WEBKIT_WINDOW_MIN || !info.mime.starts_with("audio/") {
        return None;
    }
    let requested = Range::parse(Some(range), info.total)?;
    let end = requested.end.min((key.1 * BLOCK).saturating_add(BLOCK - 1));
    Some(Tail {
        start,
        end,
        total: info.total,
        tag: info.tag,
        intro: (intro.is_some() && end == info.total - 1 && info.total - start <= 64 * 1024)
            .then_some(intro_key),
    })
}

impl Tail {
    pub(super) fn span(&self) -> (u64, u64) {
        (self.start, self.end)
    }

    pub(super) async fn read(
        self,
        core: &Arc<Core>,
        source: &Remote,
    ) -> Result<Option<Upstream>, StatusCode> {
        // Once this request owns a slot, preserve a live intro until the
        // footer headers arrive so a slow probe can still return to it.
        let _intro = self
            .intro
            .as_ref()
            .and_then(|key| core.media.downloads.current(key));
        let range = format!("bytes={}-{}", self.start, self.end);
        let mut response = fetch(core, source, Some(&range), Method::GET).await?;
        let status = response.status();
        if matches!(status, StatusCode::OK | StatusCode::RANGE_NOT_SATISFIABLE) {
            // Retry at the regular boundary if this shortened range isn't
            // supported or the cached length no longer matches. Drop a
            // whole-file reply before it transfers the discarded prefix.
            return Ok(None);
        }
        if status != StatusCode::PARTIAL_CONTENT {
            // Never replay a transport or authentication error.
            return Ok(Some(response));
        }
        if response.content_length() != Some(self.end - self.start + 1)
            || bounds(&response) != Some((self.start, self.end, self.total))
            || validator(&response) != self.tag
        {
            return Ok(None);
        }
        let mime = source.content_type(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|h| h.to_str().ok()),
        );
        if !mime.starts_with("audio/") {
            return Ok(None);
        }
        if let Ok(value) = header::HeaderValue::from_str(&mime) {
            response.headers_mut().insert(header::CONTENT_TYPE, value);
        }
        response.headers_mut().insert(
            header::ACCEPT_RANGES,
            header::HeaderValue::from_static("bytes"),
        );
        Ok(Some(response))
    }
}

#[cfg(all(test, any(target_os = "ios", target_os = "macos")))]
mod tests {
    use super::*;
    use std::sync::Mutex;

    const TOTAL: u64 = 46_080_044;
    const OFFSET: u64 = 1199 * 19_200 + 44;

    #[tokio::test]
    async fn the_initial_block_survives_a_webkit_footer_probe_on_a_slow_link() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().into()).unwrap();
        core.start_media().await.unwrap();
        let calls = Arc::new(Mutex::new(Vec::new()));
        let log = calls.clone();
        let app = Router::new().route(
            "/track.wav",
            get(move |headers: HeaderMap| {
                let log = log.clone();
                async move {
                    let range = headers[header::RANGE].to_str().unwrap();
                    let span = Range::parse(Some(range), TOTAL).unwrap();
                    log.lock().unwrap().push(span.start);
                    let body = if span.start == 0 {
                        Body::from_stream(async_stream::stream! {
                            yield Ok::<_, Error>([42; 16].as_slice());
                            std::future::pending::<()>().await;
                        })
                    } else {
                        tokio::time::sleep(Duration::from_millis(650)).await;
                        Body::from(vec![42; (span.end - span.start + 1) as usize])
                    };
                    span.response(TOTAL, "audio/wav", body)
                }
            }),
        );
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let raw = format!("http://{}/track.wav", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let url = core.remote_url(&raw, None, "test", true);
        // The 2-byte type probe is followed by a read of the final 8 KiB,
        // then the decoder returns to the start for the first audio packets.
        for (start, len) in [(0, 2), (TOTAL - 8236, 8236), (0, 16)] {
            let data = core
                .http
                .get(&url)
                .header(header::RANGE, format!("bytes={start}-{}", start + len - 1))
                .send()
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap();
            assert_eq!(data.len() as u64, len);
        }
        assert_eq!(*calls.lock().unwrap(), vec![0, TOTAL - 8236]);
        server.abort();
    }

    #[tokio::test]
    async fn a_late_seek_fetches_only_the_missing_tail_without_publishing_partial_cache() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().into()).unwrap();
        core.start_media().await.unwrap();
        let calls = Arc::new(Mutex::new(Vec::new()));
        let log = calls.clone();
        let app = Router::new().route(
            "/{kind}/track.wav",
            get(move |Route(kind): Route<String>, headers: HeaderMap| {
                let log = log.clone();
                async move {
                    let range = headers[header::RANGE].to_str().unwrap();
                    let span = Range::parse(Some(range), TOTAL).unwrap();
                    log.lock().unwrap().push((span.start, span.end));
                    let short = span.start == OFFSET;
                    if short && kind == "rejected" {
                        return StatusCode::RANGE_NOT_SATISFIABLE.into_response();
                    }
                    if short && kind == "ignored" {
                        return "whole file".into_response();
                    }
                    let changed = kind == "changed" && span.start > 0;
                    let bytes = vec![
                        if short && kind != "valid" { 99 } else { 42 };
                        (span.end - span.start + 1) as usize
                    ];
                    let mut response = span.response(TOTAL, "audio/wav", Body::from(bytes));
                    response.headers_mut().insert(
                        header::ETAG,
                        header::HeaderValue::from_static(if changed { "new" } else { "old" }),
                    );
                    if short && kind == "malformed" {
                        response.headers_mut().insert(
                            header::CONTENT_RANGE,
                            header::HeaderValue::from_static("bytes 0-4/10"),
                        );
                    }
                    response
                }
            }),
        );
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        for mode in ["valid", "malformed", "changed", "rejected", "ignored"] {
            calls.lock().unwrap().clear();
            let raw = format!("{base}/{mode}/track.wav");
            let url = core.remote_url(&raw, None, "test", true);
            let read = |range: String| core.http.get(&url).header(header::RANGE, range).send();
            let request = || format!("bytes={OFFSET}-");
            let first = read("bytes=0-".into())
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap();
            assert_eq!(first.len() as u64, BLOCK);
            let response = read(request()).await.unwrap();
            assert_eq!(response.status(), 206);
            let short_end = 11 * BLOCK - 1;
            let expected_end = if mode == "valid" {
                short_end
            } else {
                OFFSET + BLOCK - 1
            };
            assert_eq!(
                response.headers()[header::CONTENT_RANGE],
                format!("bytes {OFFSET}-{expected_end}/{TOTAL}")
            );
            let data = response.bytes().await.unwrap();
            assert!(data.iter().all(|b| *b == 42));
            assert_eq!(data.len() as u64, expected_end - OFFSET + 1);
            let observed = calls.lock().unwrap().clone();
            assert_eq!(observed[0], (0, BLOCK - 1));
            assert_eq!(observed[1], (OFFSET, short_end));
            let key = digest("test", &raw);
            if mode == "valid" {
                assert_eq!(observed.len(), 2);
                assert!(core.media.cache.get(key.clone(), 10).await.is_none());
                // Fetch both adjacent blocks then replay the same seek. Disk
                // hits should no longer cause an abbreviated upstream read.
                for part in [10, 11] {
                    let data = read(format!("bytes={}-", part as u64 * BLOCK))
                        .await
                        .unwrap()
                        .bytes()
                        .await
                        .unwrap();
                    assert_eq!(data.len() as u64, BLOCK);
                }
            } else {
                assert_eq!(
                    &observed[2..],
                    &[(10 * BLOCK, 11 * BLOCK - 1), (11 * BLOCK, 12 * BLOCK - 1)]
                );
            }
            assert_eq!(
                core.media.cache.get(key, 0).await.is_some(),
                mode != "changed"
            );
            let replay = read(request()).await.unwrap().bytes().await.unwrap();
            assert_eq!(replay.len() as u64, BLOCK);
            assert_eq!(calls.lock().unwrap().len(), 4);
        }
        server.abort();
    }
}
