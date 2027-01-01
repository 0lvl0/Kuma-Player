use super::*;
use cache::BLOCK;
use std::sync::atomic::{AtomicUsize, Ordering};
use tempfile::tempdir;

#[tokio::test]
async fn streaming_grants_skip_the_busy_catalog_but_never_outlive_revocation() {
    use futures_util::FutureExt;
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    let base = "https://media.example";
    let url = format!("{base}/api/media/1");
    let work = "kikoeru:root-1:1";
    crate::library::upsert_remote(&core.db.lock().unwrap(), base, "fixture", false).unwrap();
    let scope = kikoeru::queue_scope(&core, work).unwrap();
    let grant = || {
        core.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO kikoeru_resources VALUES (?1,?2,?3)",
                rusqlite::params![scope, Sha256::digest(url.as_bytes()).as_slice(), work],
            )
            .unwrap();
    };
    grant();
    let remote = Remote::from_track(&url, &scope, true, &Value::Null);
    assert!(remote.active(&core).await);
    {
        let db = core.db.lock().unwrap();
        db.execute("UPDATE library_roots SET status='unreachable'", [])
            .unwrap();
        // A warm reader must not even yield while the scan owns the DB.
        assert_eq!(remote.clone().active(&core).now_or_never(), Some(true));
        db.execute("DELETE FROM kikoeru_resources", []).unwrap();
    }
    assert!(!remote.active(&core).await);
    grant();
    assert!(remote.active(&core).await);
    {
        let db = core.db.lock().unwrap();
        let tx = db.unchecked_transaction().unwrap();
        tx.execute("UPDATE library_roots SET status='removed'", [])
            .unwrap();
        tx.rollback().unwrap();
    }
    assert!(remote.active(&core).await);
    core.db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO kikoeru_accounts VALUES (?1,'next',x'00')",
            [base],
        )
        .unwrap();
    assert!(!remote.active(&core).await);
    core.db
        .lock()
        .unwrap()
        .execute("DELETE FROM kikoeru_accounts", [])
        .unwrap();
    assert!(remote.active(&core).await);
    core.dispatch("library:clearRootIndex", json!({"rootId":1}))
        .await
        .unwrap();
    assert!(!remote.active(&core).await);
}

#[test]
fn range_syntax() {
    assert_eq!(
        Range::parse(Some("bytes=-2"), 9),
        Some(Range {
            start: 7,
            end: 8,
            partial: true
        })
    );
    assert_eq!(
        Range::parse(Some("bytes=1-"), 9),
        Some(Range {
            start: 1,
            end: 8,
            partial: true
        })
    );
    assert_eq!(
        Range::parse(Some("bytes=2-500"), 9),
        Some(Range {
            start: 2,
            end: 8,
            partial: true
        })
    );
    for invalid in [
        "bytes=-0",
        "bytes=99-",
        "bytes=4-0",
        "items=0-8",
        "bytes=1-3,5-6",
        "bytes=-",
    ] {
        assert!(Range::parse(Some(invalid), 9).is_none())
    }
}

#[tokio::test]
async fn browsing_indexed_media_retains_no_routes_and_cannot_retarget_old_links() {
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().join("profile")).unwrap();
    core.start_media().await.unwrap();
    let root = dir.path().join("music");
    let work = root.join("album");
    std::fs::create_dir_all(&work).unwrap();
    std::fs::write(work.join("b.wav"), b"second").unwrap();
    std::fs::write(work.join("b.lrc"), "[00:01]test").unwrap();
    std::fs::write(work.join("cover.jpg"), b"cover").unwrap();
    crate::library::allow_scan(&core, &root).unwrap();
    let scanned = core
        .dispatch("library:scan", json!({"rootPath":root}))
        .await
        .unwrap();
    let card = &scanned["works"][0];
    let url = card["coverPath"].as_str().unwrap();
    assert_eq!(
        core.http
            .get(url)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap(),
        "cover"
    );
    let detail = core
        .dispatch("library:workFiles", card["id"].clone())
        .await
        .unwrap();
    let song = &detail["mediaFiles"][0];
    let audio = song["url"].as_str().unwrap();
    assert_eq!(core.durable_url(audio).unwrap(), song["path"]);
    let sub = &song["matchedSubtitle"]["url"];
    assert_eq!(
        core.dispatch("subtitle:parse", json!({"path":sub}))
            .await
            .unwrap()[0]["sourceText"],
        "test"
    );
    assert!(core.media.sources.read().unwrap().is_empty());
    core.dispatch(
        "playback:saveState",
        json!({"filePath":audio,"positionMs":10,"durationMs":100}),
    )
    .await
    .unwrap();
    assert_eq!(
        core.dispatch("playback:getState", song["path"].clone())
            .await
            .unwrap()["positionMs"],
        10
    );
    // A new track takes the previous position in the directory.
    std::fs::write(work.join("a.wav"), b"first").unwrap();
    core.dispatch("library:scan", json!({"rootPath":scanned["rootPath"]}))
        .await
        .unwrap();
    assert_eq!(
        core.http
            .get(audio)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap(),
        "second"
    );
    let refreshed = core
        .dispatch("library:workFiles", card["id"].clone())
        .await
        .unwrap();
    assert_eq!(refreshed["mediaFiles"][1]["url"], audio);
    core.dispatch("library:clearRootIndex", json!({"rootId":1}))
        .await
        .unwrap();
    assert!(core.durable_url(audio).is_none());
    assert_eq!(
        core.dispatch(
            "playback:saveState",
            json!({"filePath": audio, "positionMs":30})
        )
        .await
        .unwrap()["ok"],
        false
    );
    for old in [url, audio] {
        assert!(!core
            .http
            .get(old)
            .send()
            .await
            .unwrap()
            .status()
            .is_success());
    }
}

#[tokio::test]
async fn numeric_covers_are_resolved_from_grants_without_retaining_each_catalog_page() {
    use axum::{extract::Query, routing::post, Json};
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let app = Router::new()
        .route("/mount/api/health",get(|| async {"ok"}))
        .route("/mount/api/auth/me", post(|Json(input):Json<Value>| async move {
            Json(json!({"token":input["name"]}))
        }))
        .route("/mount/api/works",get(|Query(query):Query<HashMap<String,u64>>| async move {
            let page=query["page"];
            let count=query["pageSize"];
            let works = (1..=count).map(|offset|json!({"id":(page-1)*count+offset})).collect::<Vec<_>>();
            Json(json!({"works":works,"pagination":{"currentPage":page,"totalCount":1200,"pageSize":count}}))
        }))
        .route("/mount/api/cover/{id}",get(|Route(id):Route<String>, headers:HeaderMap| async move {
            format!("{}:{id}", headers[header::AUTHORIZATION].to_str().unwrap())
        }));
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let base = format!("http://{}/mount", listener.local_addr().unwrap());
    let site = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let connect = |user: &str| {
        core.dispatch(
            "kikoeru:connect",
            json!({
                "serverUrl":base,"username":user,"password":"test"
            }),
        )
    };
    let root = connect("first").await.unwrap()["root"]["id"].clone();
    let page = |page: u64| {
        core.dispatch(
            "kikoeru:listWorks",
            json!({
                "rootId":root, "pageSize":100, "page":page
            }),
        )
    };
    let first = page(1).await.unwrap()["items"][0].clone();
    let handle = first["coverPath"].as_str().unwrap();
    let path = format!("{base}/api/cover/1");
    for p in 2..=12 {
        let result = page(p).await.unwrap();
        let last = result["items"][99]["coverPath"].as_str().unwrap();
        assert_eq!(
            core.durable_url(last),
            Some(format!("{base}/api/cover/{}", p * 100))
        );
    }
    assert!(core.media.sources.read().unwrap().is_empty());
    assert_eq!(
        core.db
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM kikoeru_resources", [], |row| row
                .get::<_, u64>(0))
            .unwrap(),
        1200
    );
    assert_eq!(core.durable_url(handle), Some(path.clone()));
    core.dispatch(
        "favorite:set",
        json!({"id":first["id"],"remote":first,"liked":true}),
    )
    .await
    .unwrap();
    core.dispatch(
        "collection:addWork",
        json!({"workId":first["id"],"remote":first,"newName":"list"}),
    )
    .await
    .unwrap();
    assert_eq!(
        core.dispatch("favorite:list", Value::Null).await.unwrap()[0]["remote"]["coverPath"],
        handle
    );
    assert_eq!(
        core.dispatch("library:listWorks", Value::Null)
            .await
            .unwrap()[0]["coverPath"],
        handle
    );
    assert!(core.media.sources.read().unwrap().is_empty());

    // The old, full registration path remains usable alongside compact links.
    let scope = kikoeru::resource_scope(&core, &path, None).unwrap();
    let old = core.remote_url(&path, None, &scope, false);
    let read = |url: &str| core.http.get(url).send();
    for link in [handle, old.as_str()] {
        assert_eq!(
            read(link).await.unwrap().bytes().await.unwrap(),
            "Bearer first:1"
        );
    }
    // A changed work number must not borrow a different work's valid grant.
    let other = core.media.cover(root.as_u64().unwrap(), 2, &scope, &path);
    assert!(core.durable_url(&other).is_none());
    assert_eq!(read(&other).await.unwrap().status(), 403);

    connect("second").await.unwrap();
    let new = page(1).await.unwrap()["items"][0]["coverPath"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(new, handle);
    assert_eq!(
        read(&new).await.unwrap().bytes().await.unwrap(),
        "Bearer second:1"
    );
    assert_eq!(read(handle).await.unwrap().status(), 403);
    assert_eq!(read(&old).await.unwrap().status(), 403);
    core.db
        .lock()
        .unwrap()
        .execute("UPDATE library_roots SET status='removed'", [])
        .unwrap();
    assert_eq!(read(&new).await.unwrap().status(), 403);
    assert!(core.durable_url(&new).is_none());
    site.abort();
}

#[tokio::test]
async fn local_media_only_uses_private_handles() {
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().join("profile")).unwrap();
    core.start_media().await.unwrap();
    let folder = dir.path().canonicalize().unwrap().join("音乐");
    std::fs::create_dir(&folder).unwrap();
    let path = folder.join("夜 #1.wav");
    std::fs::write(&path, b"0123456789").unwrap();
    crate::library::allow_scan(&core, &folder).unwrap();
    core.dispatch(
        "library:scan",
        json!({"rootPath":folder,"workDirectoryDepth":0}),
    )
    .await
    .unwrap();
    let path = if cfg!(windows) {
        let works = core
            .dispatch("library:listWorks", Value::Null)
            .await
            .unwrap();
        let files = core
            .dispatch("library:workFiles", works[0]["id"].clone())
            .await
            .unwrap();
        PathBuf::from(files["mediaFiles"][0]["path"].as_str().unwrap())
    } else {
        path
    };
    let url = core.local_url(&path);
    assert_eq!(core.local_url(&path), url);
    assert_eq!(core.durable_url(&url).unwrap(), path.to_str().unwrap());
    assert!(!url.contains("夜"));
    assert!(url.ends_with(".wav"));
    let client = &core.http;
    let resp = client
        .get(&url)
        .header(header::RANGE, "bytes=2-5")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 206);
    assert_eq!(resp.headers()["content-range"], "bytes 2-5/10");
    assert_eq!(resp.bytes().await.unwrap().as_ref(), b"2345");
    let head = client.head(&url).send().await.unwrap();
    assert_eq!(head.headers()["content-length"], "10");
    let resp = client
        .get(&url)
        .header(header::RANGE, "bytes=10-")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 416);
    let guessed = url.replacen("/kuma/", "/kuma/invalid", 1);
    assert_eq!(client.get(guessed).send().await.unwrap().status(), 404);
    assert!(core
        .dispatch("subtitle:parse", json!({"path":url}))
        .await
        .is_err());
    assert!(core
        .dispatch(
            "mediaCache:resolve",
            json!({"url":"https://invalid.example/file.wav","workId":"n/a"})
        )
        .await
        .is_err());
}

#[tokio::test]
async fn authenticated_ranges_cross_blocks_and_survive_restart() {
    const TOTAL: u64 = BLOCK * 2 + 160;
    let count = Arc::new(AtomicUsize::new(0));
    let seen = count.clone();
    let router = Router::new().route(
        "/song",
        get(move |headers: HeaderMap| {
            let seen = seen.clone();
            async move {
                seen.fetch_add(1, Ordering::SeqCst);
                if headers.get("authorization").and_then(|v| v.to_str().ok())
                    != Some("Bearer sample-token")
                {
                    return StatusCode::UNAUTHORIZED.into_response();
                }
                let r = Range::parse(headers.get("range").and_then(|v| v.to_str().ok()), TOTAL)
                    .unwrap();
                let bytes = (r.start..=r.end)
                    .map(|v| (v % 251) as u8)
                    .collect::<Vec<_>>();
                r.response(TOTAL, "audio/mpeg", Body::from(bytes))
            }
        }),
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/song", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let dir = tempdir().unwrap();
    let open = || Core::open(dir.path().into()).unwrap();
    let app = open();
    app.start_media().await.unwrap();
    let source = app.remote_url(&url, Some("sample-token"), "fixture-A", true);
    let client = app.http.clone();
    let fetch =
        |address: &str, range: String| client.get(address).header(header::RANGE, range).send();
    let range = format!("bytes={}-{}", BLOCK - 5, BLOCK + 5);
    let (a, b) = tokio::join!(fetch(&source, range.clone()), fetch(&source, range));
    for r in [a, b] {
        assert_eq!(
            r.unwrap().bytes().await.unwrap(),
            (BLOCK - 5..=BLOCK + 5)
                .map(|i| (i % 251) as u8)
                .collect::<Vec<u8>>()
        );
    }
    assert_eq!(count.load(Ordering::SeqCst), 2);
    let tail = fetch(&source, "bytes=-20".to_owned()).await.unwrap();
    assert_eq!(tail.bytes().await.unwrap().len(), 20);
    assert_eq!(count.load(Ordering::SeqCst), 3);
    // Only the first five bytes of the middle block were requested. Its
    // independent transfer can still be committing when the tiny tail arrives.
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while app.media_stats()["activeDownloads"] != 0 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("all three block downloads should finish before simulating restart");
    assert_eq!(
        app.dispatch("mediaCache:stats", Value::Null).await.unwrap()["usedBytes"],
        TOTAL
    );
    task.abort();
    drop(app);
    let app = open();
    app.start_media().await.unwrap();
    let restored = app.remote_url(&url, Some("renewed"), "fixture-A", true);
    let other = app.remote_url(&url, Some("other"), "fixture-B", true);
    let payload = json!({"workId":"sample","tracks":[{"url":restored},{"url":other}]});
    assert_eq!(
        app.dispatch("mediaCache:audioStatus", payload.clone())
            .await
            .unwrap(),
        json!([0])
    );
    assert_eq!(
        client
            .get(&restored)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
            .len() as u64,
        TOTAL
    );
    assert!(app
        .dispatch("mediaCache:setLimit", json!({"maxBytes":1}))
        .await
        .is_err());
    let result = app.dispatch("mediaCache:clear", Value::Null).await.unwrap();
    assert_eq!(result["usedBytes"], 0);
    assert_eq!(
        app.dispatch("mediaCache:audioStatus", payload)
            .await
            .unwrap(),
        json!([])
    );
}

#[tokio::test]
async fn two_readers_can_start_before_completion_and_clear_cannot_resurrect_data() {
    use tokio::{
        sync::Notify,
        time::{timeout, Duration},
    };
    let finish = Arc::new(Notify::new());
    let signal = finish.clone();
    let hits = Arc::new(AtomicUsize::new(0));
    let count = hits.clone();
    let app = Router::new().route(
        "/slow",
        get(move || {
            let signal = signal.clone();
            count.fetch_add(1, Ordering::SeqCst);
            async move {
                let stream = async_stream::stream! {
                    yield Ok::<_,std::io::Error>(b"abcd".as_slice());
                    signal.notified().await;
                    yield Ok(b"efgh".as_slice());
                };
                Range::parse(Some("bytes=0-7"), 8).unwrap().response(
                    8,
                    "audio/wav",
                    Body::from_stream(stream),
                )
            }
        }),
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/slow", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    for clear in [false, true] {
        let address = core.remote_url(&url, None, if clear { "second" } else { "first" }, true);
        let fetch = |range: &str| core.http.get(&address).header(header::RANGE, range).send();
        let probe = timeout(Duration::from_secs(2), async {
            fetch("bytes=0-1").await.unwrap().bytes().await.unwrap()
        })
        .await
        .unwrap();
        assert_eq!(&probe[..], b"ab");
        let mut user = fetch("bytes=2-").await.unwrap();
        let first = timeout(Duration::from_secs(2), user.chunk())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(&first[..], b"cd");
        if clear {
            core.dispatch("mediaCache:clear", Value::Null)
                .await
                .unwrap();
        }
        assert_eq!(core.media.cache.stats(GIB).await.unwrap()["usedBytes"], 0);
        finish.notify_one();
        assert_eq!(&user.bytes().await.unwrap()[..], b"efgh");
        let expected = if clear { 0 } else { 8 };
        assert_eq!(
            core.media.cache.stats(GIB).await.unwrap()["usedBytes"],
            expected
        );
    }
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    server.abort();
}

#[tokio::test]
async fn a_timed_out_audio_read_can_retry_without_waiting_through_a_second_timeout() {
    use std::{sync::atomic::AtomicBool, time::Duration};
    let dir = tempdir().unwrap();
    let mut core = Core::open(dir.path().into()).unwrap();
    Arc::get_mut(&mut core).unwrap().http = reqwest::Client::builder()
        .no_proxy()
        .read_timeout(Duration::from_millis(200))
        .build()
        .unwrap();
    core.start_media().await.unwrap();
    let attempts = Arc::new(AtomicUsize::new(0));
    let hits = attempts.clone();
    let online = Arc::new(AtomicBool::new(false));
    let available = online.clone();
    let router = Router::new().route(
        "/audio",
        get(move || {
            hits.fetch_add(1, Ordering::SeqCst);
            let ready = available.load(Ordering::SeqCst);
            async move {
                if !ready {
                    std::future::pending::<()>().await;
                }
                "ready"
            }
        }),
    );
    let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let origin = format!("http://{}/audio", socket.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
    let song = core.remote_url(&origin, None, "fixture", true);
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(4))
        .build()
        .unwrap();
    let read = || client.get(&song).header(header::RANGE, "bytes=0-").send();
    let response = read().await.unwrap();
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
    online.store(true, Ordering::SeqCst);
    assert_eq!(read().await.unwrap().bytes().await.unwrap(), "ready");
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    server.abort();
}

#[tokio::test]
async fn gateway_reports_only_transient_playable_failures_and_never_discloses_urls() {
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let received = Arc::new(std::sync::Mutex::new(Vec::new()));
    let events = received.clone();
    core.events(move |name, data| {
        if name == "mediaCache:transientFailure" {
            events.lock().unwrap().push(data);
        }
    });
    let app = Router::new().route(
        "/{code}/private.mp3",
        get(|Route(code): Route<u16>| async move { StatusCode::from_u16(code).unwrap() }),
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let site = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut expected = vec![];
    for (code, cache) in [
        (404, true),
        (403, true),
        (408, true),
        (429, true),
        (503, true),
        (502, false),
        (416, true),
    ] {
        let raw = format!("{base}/{code}/private.mp3?key=secret");
        let url = core.remote_url(&raw, None, "me", cache);
        assert_eq!(core.http.get(url).send().await.unwrap().status(), code);
        if cache && matches!(code, 408 | 429 | 503) {
            expected.push(json!(digest("me", &raw)));
        }
    }
    let local = core.local_url(Path::new("/private/unregistered.mp3"));
    assert_eq!(core.http.get(local).send().await.unwrap().status(), 403);
    assert_eq!(&*received.lock().unwrap(), &expected);
    let incidents = core
        .dispatch("diagnostics:list", Value::Null)
        .await
        .unwrap();
    assert_eq!(incidents[0]["kind"], "gateway");
    assert_eq!(incidents[0]["code"], 403);
    let upstream = incidents
        .as_array()
        .unwrap()
        .iter()
        .skip(1)
        .map(|e| {
            assert_eq!(e["kind"], "upstream");
            e["code"].as_u64().unwrap()
        })
        .collect::<Vec<_>>();
    assert_eq!(upstream, vec![502, 503, 429, 408, 403, 404]);
    for sensitive in ["secret", "private", base.as_str()] {
        assert!(!incidents.to_string().contains(sensitive));
    }
    site.abort();
}

#[tokio::test]
async fn a_reset_connection_does_not_trigger_a_second_unbounded_request() {
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let raw = format!("http://{}/song.mp3", listener.local_addr().unwrap());
    let hits = Arc::new(AtomicUsize::new(0));
    let count = hits.clone();
    let server = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            count.fetch_add(1, Ordering::SeqCst);
            let _ = socket.read(&mut [0; 1024]).await;
        }
    });
    let url = core.remote_url(&raw, None, "test", true);
    let response = core
        .http
        .get(url)
        .header("Range", "bytes=0-")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 502);
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
async fn webkit_reopens_a_range_before_headers_without_a_second_download() {
    use tokio::time::{sleep, timeout, Duration};
    // The same request sequence as a 60s WAV in WKWebView. After scanning
    // the header, WebKit cancels its first stream and probes the last bytes.
    const TOTAL: u64 = 2_646_044;
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let waiting = Arc::new(tokio::sync::Notify::new());
    let signal = waiting.clone();
    let hits = Arc::new(AtomicUsize::new(0));
    let seen = hits.clone();
    let app = Router::new().route(
        "/track.wav",
        get(move |headers: HeaderMap| {
            let seen = seen.clone();
            let signal = signal.clone();
            async move {
                let span = Range::parse(headers[header::RANGE].to_str().ok(), TOTAL).unwrap();
                if span.start == BLOCK {
                    seen.fetch_add(1, Ordering::SeqCst);
                    signal.notify_one();
                    sleep(Duration::from_millis(650)).await;
                }
                let data = vec![42; (span.end - span.start + 1) as usize];
                span.response(TOTAL, "audio/wav", Body::from(data))
            }
        }),
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let raw = format!("http://{}/track.wav", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let url = core.remote_url(&raw, None, "sample", true);
    let Some(Source::Remote(source)) = core.media.lookup(&url) else {
        unreachable!()
    };
    let body = stream::serve(core.clone(), source, Some("bytes=0-"), Method::GET, false)
        .await
        .into_body();
    let first = tokio::spawn(async move { axum::body::to_bytes(body, TOTAL as usize).await });
    timeout(Duration::from_secs(3), waiting.notified())
        .await
        .unwrap();
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    sleep(Duration::from_millis(50)).await;
    let response = core
        .http
        .get(&url)
        .header("Range", format!("bytes={}-", TOTAL - 8))
        .send()
        .await
        .unwrap();
    assert_eq!(response.bytes().await.unwrap().as_ref(), &[42; 8]);
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    assert_eq!(
        core.media.cache.stats(GIB).await.unwrap()["usedBytes"],
        TOTAL
    );
    server.abort();
}

#[tokio::test]
async fn abandoned_probes_release_the_transfer_and_a_retry_uses_a_fresh_stream() {
    use tokio::time::{sleep, timeout, Duration};
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let count = hits.clone();
    let app = Router::new().route(
        "/track.mp3",
        get(move || {
            let first = count.fetch_add(1, Ordering::SeqCst) == 0;
            async move {
                if first {
                    let stream = async_stream::stream! {
                        yield Ok::<_,std::io::Error>(b"ab".as_slice());
                        std::future::pending::<()>().await;
                    };
                    Range::parse(Some("bytes=0-"), BLOCK).unwrap().response(
                        BLOCK,
                        "audio/mpeg",
                        Body::from_stream(stream),
                    )
                } else {
                    ([(header::CONTENT_TYPE, "audio/mpeg")], "online").into_response()
                }
            }
        }),
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let raw = format!("http://{}/track.mp3", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let url = core.remote_url(&raw, None, "sample", true);
    let key = (digest("sample", &raw), 0, 0);
    let response = core
        .http
        .get(&url)
        .header("Range", "bytes=0-1")
        .send()
        .await
        .unwrap();
    assert_eq!(response.bytes().await.unwrap(), "ab");
    timeout(Duration::from_secs(3), async {
        while core.media.downloads.is_active(&key) {
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(core.media.cache.stats(GIB).await.unwrap()["usedBytes"], 0);
    assert_eq!(
        core.http
            .get(url)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap(),
        "online"
    );
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    assert_eq!(
        core.dispatch("diagnostics:list", Value::Null)
            .await
            .unwrap(),
        json!([])
    );
    server.abort();
}

#[tokio::test]
async fn incomplete_upstreams_do_not_become_cached_files() {
    let app = Router::new().route(
        "/interrupted.mp3",
        get(|| async {
            // The announced range and body do not agree.
            Response::builder()
                .status(206)
                .header(header::CONTENT_RANGE, "bytes 0-9/10")
                .header(header::CONTENT_TYPE, "audio/mpeg")
                .body(Body::from("abc"))
                .unwrap()
        }),
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/interrupted.mp3", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let address = core.remote_url(&url, None, "broken", true);
    let received = Arc::new(std::sync::Mutex::new(Vec::new()));
    let events = received.clone();
    core.events(move |name, data| {
        if name == "mediaCache:transientFailure" {
            events.lock().unwrap().push(data);
        }
    });
    let result = core
        .dispatch(
            "mediaCache:prefetchAudio",
            json!({"url":address,"workId":"test"}),
        )
        .await
        .unwrap();
    assert_eq!(result["status"], "unavailable");
    assert!(received.lock().unwrap().is_empty());
    let key = (digest("broken", &url), 0, 0);
    assert!(core.media.downloads.backoff.pending(&key, None).is_none());
    if let Ok(r) = core.http.get(address).send().await {
        assert!(r.bytes().await.is_err());
    }
    assert_eq!(
        core.media.downloads.backoff.pending(&key, None).unwrap().1,
        StatusCode::BAD_GATEWAY
    );
    assert_eq!(
        *received.lock().unwrap(),
        vec![json!(digest("broken", &url))]
    );
    assert_eq!(core.media.cache.stats(GIB).await.unwrap()["usedBytes"], 0);
    server.abort();
}

#[tokio::test]
async fn second_block_failures_signal_only_transient_playback_errors() {
    let app = Router::new().route(
        "/{code}/track.mp3",
        get(|Route(code): Route<u16>, headers: HeaderMap| async move {
            let total = BLOCK + 1;
            let span = Range::parse(headers[header::RANGE].to_str().ok(), total).unwrap();
            if span.start == BLOCK {
                return StatusCode::from_u16(code).unwrap().into_response();
            }
            span.response(total, "audio/mpeg", Body::from(vec![42; BLOCK as usize]))
        }),
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let received = Arc::new(std::sync::Mutex::new(Vec::new()));
    let events = received.clone();
    core.events(move |name, data| {
        if name == "mediaCache:transientFailure" {
            events.lock().unwrap().push(data);
        }
    });
    for code in [403, 429, 503] {
        let raw = format!("{base}/{code}/track.mp3");
        let url = core.remote_url(&raw, None, "sample", true);
        let response = core
            .http
            .get(url)
            .header("Range", "bytes=0-")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 206);
        assert!(response.bytes().await.is_err());
        let keys = std::mem::take(&mut *received.lock().unwrap());
        if code == 403 {
            assert!(keys.is_empty());
        } else {
            assert_eq!(keys, vec![json!(digest("sample", &raw))]);
        }
    }
    server.abort();
}

#[tokio::test]
async fn head_and_range_requests_to_a_non_seekable_server() {
    let downloads = Arc::new(AtomicUsize::new(0));
    let count = downloads.clone();
    let app = Router::new().route(
        "/raw",
        get(move |method: Method| {
            if method != Method::HEAD {
                count.fetch_add(1, Ordering::SeqCst);
            }
            async move {
                let mut data = vec![0; BLOCK as usize + 200];
                data[BLOCK as usize..BLOCK as usize + 3].copy_from_slice(b"abc");
                data
            }
        }),
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/raw", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let address = core.remote_url(&url, None, "unseekable", true);
    let head = core.http.head(&address).send().await.unwrap();
    assert_eq!(
        head.headers()[header::CONTENT_LENGTH],
        format!("{}", BLOCK + 200)
    );
    assert_eq!(downloads.load(Ordering::SeqCst), 0);
    let range = format!("bytes={}-{}", BLOCK, BLOCK + 2);
    let response = core
        .http
        .get(&address)
        .header(header::RANGE, range)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 206);
    assert_eq!(&response.bytes().await.unwrap()[..], b"abc");
    assert_eq!(downloads.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
async fn media_names_keep_catalog_punctuation_and_ignore_url_parameters() {
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    for (name, path, ext, mime) in [
        (
            Some("音声 #1/第一话 试音.mp3"),
            "opaque",
            "mp3",
            Some("audio/mpeg"),
        ),
        (
            Some("中文目录/这是？ #2 ? 试听.wav"),
            "opaque",
            "wav",
            Some("audio/wav"),
        ),
        (Some("目录 #1/无扩展名 ? 正片"), "opaque", "bin", None),
        (None, "original.flac", "flac", Some("audio/flac")),
        (None, "opaque", "bin", None),
        (
            Some("https://example.invalid/mix?name=preview.mp3"),
            "opaque",
            "bin",
            None,
        ),
    ] {
        let raw = format!("http://127.0.0.1:12345/{path}?variant=other.ogg#part.mp3");
        let track = json!({"relativePath":name});
        let address = core.media.named_remote(&raw, None, "fixture", true, &track);
        assert!(address.ends_with(&format!("/file.{ext}")), "{name:?}");
        let Some(Source::Remote(source)) = core.media.lookup(&address) else {
            panic!("missing route")
        };
        assert_eq!(source.mime, mime, "{name:?}");
        assert_eq!(source.url, raw);
    }
}

#[tokio::test]
async fn opaque_media_urls_keep_their_type_and_changed_size_is_not_an_offline_hit() {
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let app = Router::new().route("/media/123", get(|| async { b"abc".to_vec() }));
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/media/123", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let media = |n: u64| {
        core.media.named_remote(
            &url,
            None,
            "record",
            true,
            &json!({"relativePath":"声轨/1.mp3","sizeBytes":n}),
        )
    };
    let first = media(3);
    assert!(first.ends_with("file.mp3"));
    let response = core.http.get(&first).send().await.unwrap();
    assert_eq!(response.headers()[header::CONTENT_TYPE], "audio/mpeg");
    assert_eq!(&response.bytes().await.unwrap()[..], b"abc");
    let second = media(4);
    assert_ne!(first, second);
    let ids = json!({"workId":"test","tracks":[{"url":first},{"url":second}]});
    assert_eq!(
        core.dispatch("mediaCache:audioStatus", ids).await.unwrap(),
        json!([0])
    );
    server.abort();
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn online_matroska_uses_scoped_cache_across_restarts_and_releases_on_clear() {
    let bytes = include_bytes!("../../../../tests/e2e/fixtures/tauri-h264-aac.mkv");
    let hits = Arc::new(AtomicUsize::new(0));
    let count = hits.clone();
    let app = Router::new().route(
        "/media",
        get(move |headers: HeaderMap| {
            count.fetch_add(1, Ordering::SeqCst);
            async move {
                let total = bytes.len() as u64;
                let span = Range::parse(headers.get("range").and_then(|v| v.to_str().ok()), total)
                    .unwrap();
                span.response(
                    total,
                    "application/octet-stream",
                    Body::from(&bytes[span.start as usize..=span.end as usize]),
                )
            }
        }),
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/media", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let dir = tempdir().unwrap();
    for offline in [false, true] {
        let core = Core::open(dir.path().into()).unwrap();
        core.start_media().await.unwrap();
        let address = core.media.named_remote(
            &url,
            None,
            "movie",
            true,
            &json!({"relativePath":"show.mkv"}),
        );
        let resp = core
            .http
            .get(&address)
            .header("Range", "bytes=0-9")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 206);
        assert_eq!(resp.headers()["content-type"], "video/mp4");
        assert_eq!(&resp.bytes().await.unwrap()[4..8], b"ftyp");
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        if offline {
            core.dispatch("mediaCache:clear", Value::Null)
                .await
                .unwrap();
            assert!(!core
                .http
                .get(address)
                .send()
                .await
                .unwrap()
                .status()
                .is_success());
        } else {
            server.abort();
        }
    }
}

#[tokio::test]
async fn media_cache_is_optional_and_never_needed_for_local_startup() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path().join("media-cache");
    std::fs::write(&dir, b"unrelated user file").unwrap();
    let core = Core::open(tmp.path().to_owned())
        .expect("local startup should tolerate an unavailable cache");
    core.start_media().await.unwrap();
    assert!(core
        .dispatch("mediaCache:stats", Value::Null)
        .await
        .is_err());
    assert!(core
        .dispatch("library:listWorks", Value::Null)
        .await
        .is_ok());
    let app = Router::new().route("/music", get(|| async { b"music".to_vec() }));
    let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/music", socket.local_addr().unwrap());
    let site = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    let handle = core.remote_url(&url, None, "temp", true);
    assert_eq!(
        &core
            .http
            .get(handle)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()[..],
        b"music"
    );
    site.abort();
    assert_eq!(std::fs::read(dir).unwrap(), b"unrelated user file");
}

#[tokio::test]
async fn malformed_cache_is_quarantined_only_when_requested() {
    let tmp = tempdir().unwrap();
    let dir = tmp.path().join("media-cache");
    std::fs::create_dir(&dir).unwrap();
    let file = dir.join("media.sqlite");
    std::fs::write(&file, b"damaged").unwrap();
    let core = Core::open(tmp.path().to_owned()).unwrap();
    core.set_setting("app.appearance", &json!("dark")).unwrap();
    assert_eq!(std::fs::read(&file).unwrap(), b"damaged");
    assert_eq!(
        core.dispatch("mediaCache:stats", Value::Null)
            .await
            .unwrap()["usedBytes"],
        0
    );
    assert!(std::fs::read_dir(&dir).unwrap().flatten().any(|entry| entry
        .file_name()
        .to_string_lossy()
        .starts_with("recovery-")
        && std::fs::read(entry.path().join("media.sqlite")).unwrap() == b"damaged"));
    assert_eq!(core.setting("app.appearance"), "dark");
    let other = dir.join(format!("recovery-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&other).unwrap();
    std::fs::write(other.join("media.sqlite"), b"keep").unwrap();
    std::fs::write(other.join("user.txt"), b"keep").unwrap();
    #[cfg(unix)]
    {
        let linked = dir.join(format!("recovery-{}", uuid::Uuid::new_v4()));
        let private = tmp.path().join("private");
        std::fs::create_dir(&private).unwrap();
        std::fs::write(private.join("media.sqlite"), b"original").unwrap();
        std::os::unix::fs::symlink(private, linked).unwrap();
    }
    let stats = core
        .dispatch("mediaCache:clear", Value::Null)
        .await
        .unwrap();
    assert_eq!(stats["recoveryBytes"], 7);
    let cleared = core
        .dispatch("mediaCache:clear", json!({"includeRecovery":true}))
        .await
        .unwrap();
    assert!(cleared.get("recoveryBytes").is_none());
    assert_eq!(std::fs::read(other.join("media.sqlite")).unwrap(), b"keep");
    #[cfg(unix)]
    assert_eq!(
        std::fs::read(tmp.path().join("private/media.sqlite")).unwrap(),
        b"original"
    );
    assert!(file.is_file());
}

#[test]
fn service_routes_never_hold_a_credential_per_track() {
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().to_owned()).unwrap();
    core.media
        .prefix
        .set("http://127.0.0.1:0/kuma/test/".into())
        .unwrap();
    for scope in [
        "voice-comic:demo",
        "voice-comic:demo:cover",
        "kikoeru:fixture",
    ] {
        let handle = core.remote_url(
            "https://example.invalid/api/media/abc",
            Some("private"),
            scope,
            true,
        );
        assert!(matches!(
            core.media.lookup(&handle),
            Some(Source::Remote(Remote { token: None, .. }))
        ));
    }
    assert!(core.media.sources.read().unwrap().is_empty());
    assert_eq!(core.media_stats()["remoteRoutes"], 3);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn large_audio_ranges_bound_read_ahead_and_seek_to_exact_bytes() {
    use std::io::{Seek, SeekFrom, Write};
    const SIZE: u64 = 50 * BLOCK + 63;
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().join("profile")).unwrap();
    core.start_media().await.unwrap();
    let root = dir.path().canonicalize().unwrap().join("large");
    std::fs::create_dir(&root).unwrap();
    let path = root.join("record.wav");
    let mut data = std::fs::File::create(&path).unwrap();
    data.set_len(SIZE).unwrap();
    data.seek(SeekFrom::Start(BLOCK - 2)).unwrap();
    data.write_all(b"abCDEF").unwrap();
    data.seek(SeekFrom::End(-3)).unwrap();
    data.write_all(b"xyz").unwrap();
    drop(data);
    crate::library::allow_scan(&core, &root).unwrap();
    core.dispatch(
        "library:scan",
        json!({"rootPath":root,"workDirectoryDepth":0}),
    )
    .await
    .unwrap();
    let url = core.local_url(&path);
    let fetch = |range: &str| core.http.get(&url).header(header::RANGE, range).send();
    assert_eq!(
        core.http.head(&url).send().await.unwrap().headers()[header::CONTENT_LENGTH],
        SIZE.to_string()
    );
    let first = fetch("bytes=0-").await.unwrap();
    assert_eq!(first.status(), 206);
    assert_eq!(first.content_length(), Some(BLOCK));
    assert_eq!(
        first.headers()[header::CONTENT_RANGE],
        format!("bytes 0-{}/{SIZE}", BLOCK - 1)
    );
    let bytes = first.bytes().await.unwrap();
    assert_eq!(&bytes[bytes.len() - 2..], b"ab");
    let second = fetch(&format!("bytes={BLOCK}-{}", SIZE - 1)).await.unwrap();
    assert_eq!(second.content_length(), Some(BLOCK));
    assert_eq!(&second.bytes().await.unwrap()[..4], b"CDEF");
    let end = fetch(&format!("bytes={}-", SIZE - 3)).await.unwrap();
    assert_eq!(end.bytes().await.unwrap().as_ref(), b"xyz");
    assert_eq!(fetch("bytes=0-1").await.unwrap().content_length(), Some(2));
    assert_eq!(
        fetch(&format!("bytes={SIZE}-")).await.unwrap().status(),
        416
    );
}

#[cfg(target_os = "macos")]
#[test]
fn read_ahead_keeps_downloads_headers_suffixes_and_non_media_unchanged() {
    let n = BLOCK * 32;
    let limit = |request: Option<&str>, size, mime: &str, head| {
        Range::parse(request, size)
            .unwrap()
            .webkit_window(request, size, mime, head)
            .end
    };
    let full = Some("bytes=0-");
    assert_eq!(limit(full, n, "audio/wav", false), BLOCK - 1);
    assert_eq!(
        limit(Some("bytes=4194305-"), n, "video/mp4", false),
        BLOCK * 3
    );
    assert_eq!(limit(Some("bytes=10-44"), n, "audio/flac", false), 44);
    assert_eq!(limit(full, 4 * BLOCK, "audio/wav", false), 4 * BLOCK - 1);
    assert_eq!(limit(None, n, "video/mp4", false), n - 1);
    assert_eq!(limit(full, n, "audio/mpeg", true), n - 1);
    assert_eq!(limit(Some("bytes=-8388608"), n, "video/mp4", false), n - 1);
    assert_eq!(limit(full, n, "image/jpeg", false), n - 1);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn cache_fills_only_the_requested_media_window() {
    const TOTAL: u64 = BLOCK * 50;
    let count = Arc::new(AtomicUsize::new(0));
    let seen = count.clone();
    let server = Router::new().route(
        "/clip.mp4",
        get(move |headers: HeaderMap| {
            let seen = seen.clone();
            async move {
                seen.fetch_add(1, Ordering::SeqCst);
                let chunk = Range::parse(
                    headers.get(header::RANGE).and_then(|s| s.to_str().ok()),
                    TOTAL,
                )
                .unwrap();
                assert!(chunk.end - chunk.start < BLOCK);
                let data =
                    vec![(chunk.start / BLOCK) as u8; (chunk.end - chunk.start + 1) as usize];
                chunk.response(TOTAL, "video/mp4", Body::from(data))
            }
        }),
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let upstream = format!("http://{}/clip.mp4", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let url = core.remote_url(&upstream, None, "fixture", true);
    for index in [0, 2, 0] {
        let from = index * BLOCK;
        let r = core
            .http
            .get(&url)
            .header(header::RANGE, format!("bytes={from}-"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 206);
        assert_eq!(r.content_length(), Some(BLOCK));
        let bytes = r.bytes().await.unwrap();
        assert_eq!(bytes.len(), BLOCK as usize);
        assert!(bytes.iter().all(|b| *b == index as u8));
    }
    assert_eq!(count.load(Ordering::SeqCst), 2);
    task.abort();
}
