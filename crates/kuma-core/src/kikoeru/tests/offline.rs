use super::*;

// The download endpoint serves different bytes from the playback endpoint.
// Any upstream stream request, even from prefetch, will fail these tests.
struct PlaybackAlbum {
    core: Arc<Core>,
    site: Site,
    tracks: Vec<Value>,
    lyrics: Value,
    _dir: tempfile::TempDir,
}

impl PlaybackAlbum {
    async fn new() -> Self {
        let site = Site::new(|req| match req.path.as_str() {
            "/api/health" => "OK".into_response(),
            "/api/tracks/42" => Json(json!([
                {"type":"audio","title":"01.mp3","hash":"a","size":8,"mediaStreamUrl":"/api/media/stream/a","mediaDownloadUrl":"/api/media/original/a"},
                {"type":"audio","title":"02.mp3","hash":"b","size":8,"mediaStreamUrl":"/api/media/stream/b"},
                {"type":"video","title":"03.mp4","hash":"c","size":8,"mediaStreamUrl":"/api/media/stream/c","mediaDownloadUrl":"/api/media/original/c"},
                {"type":"text","title":"01.lrc","hash":"d","mediaDownloadUrl":"/api/media/original/d"}
            ])).into_response(),
            "/api/media/original/a" => "localMP3".into_response(),
            "/api/media/original/c" => "localMP4".into_response(),
            "/api/media/original/d" => "[00:01.00]雨声".into_response(),
            _ => StatusCode::NOT_FOUND.into_response(),
        }).await;
        let dir = tempdir().unwrap();
        let core = Core::open(dir.path().into()).unwrap();
        core.start_media().await.unwrap();
        let root =
            library::upsert_remote(&database(&core).unwrap(), &site.base, "NAS", false).unwrap();
        let files = core
            .dispatch(
                "kikoeru:getTracks",
                json!({"rootId":root["id"],"workId":42}),
            )
            .await
            .unwrap();
        let tracks = files["mediaFiles"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| {
                json!({"workId":format!("kikoeru:root-{}:42",root["id"]),"url":file["url"],
                "type":file["type"],"relativePath":file["relativePath"],
                "mediaId":file["id"],"sizeBytes":file["sizeBytes"]})
            })
            .collect();
        Self {
            core,
            site,
            tracks,
            lyrics: files["subtitleFiles"][0].clone(),
            _dir: dir,
        }
    }

    async fn download(&self) {
        let selected: Vec<_> = [0, 2]
            .into_iter()
            .map(|i| {
                let track = &self.tracks[i];
                json!({"id":track["mediaId"],"relativePath":track["relativePath"]})
            })
            .collect();
        let result = self.core.dispatch("library:offline", json!({"op":"download",
            "workId":self.tracks[0]["workId"],"upstreamId":"42","title":"雨夜","selected":selected})).await.unwrap();
        assert_eq!(result["added"], 2);
    }

    async fn resolve(&self, mut track: Value) -> Value {
        track["preferOffline"] = json!(true);
        self.core
            .dispatch("mediaCache:resolve", track)
            .await
            .unwrap()
    }

    async fn read(&self, url: &Value) -> Bytes {
        self.core
            .http
            .get(url.as_str().unwrap())
            .header(header::RANGE, "bytes=2-7")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .bytes()
            .await
            .unwrap()
    }

    fn assert_no_streams(&self) {
        assert!(!self
            .site
            .calls()
            .iter()
            .any(|c| c.path.starts_with("/api/media/stream/")));
    }
}

#[tokio::test]
async fn offline_playback_reads_matching_subtitles_locally() {
    let album = PlaybackAlbum::new().await;
    let track = &album.tracks[0];
    let lyrics = &album.lyrics;
    let result = album
        .core
        .dispatch(
            "library:offline",
            json!({
                "op":"download","workId":track["workId"],"upstreamId":"42","title":"雨夜",
                "selected":[{"id":track["mediaId"],"relativePath":track["relativePath"]},
                    {"id":lyrics["id"],"relativePath":lyrics["relativePath"]}]
            }),
        )
        .await
        .unwrap();
    assert_eq!(result["added"], 2);
    let subtitle = album
        .core
        .dispatch(
            "subtitle:parse",
            json!({
                "workId":track["workId"], "relativePath":lyrics["relativePath"],
                "mediaId":lyrics["id"],"path":lyrics["url"]
            }),
        )
        .await
        .unwrap();
    assert_eq!(subtitle[0]["sourceText"], "雨声");
    assert_eq!(
        album
            .site
            .calls()
            .iter()
            .filter(|r| r.path.ends_with("/original/d"))
            .count(),
        1
    );
}

#[tokio::test]
async fn offline_playback_web_prefers_valid_copies_only_and_skips_prefetch() {
    let album = PlaybackAlbum::new().await;
    album.download().await;
    let core = &album.core;
    let audio = &album.tracks[0];
    let local = album.resolve(audio.clone()).await;
    assert_eq!(local["offline"], true);
    assert_eq!(album.read(&local["url"]).await, "calMP3");
    let video = album.resolve(album.tracks[2].clone()).await;
    assert_eq!(video["offline"], true);
    assert_eq!(album.read(&video["url"]).await, "calMP4");
    assert!(album.resolve(album.tracks[1].clone()).await.is_string());
    let mut wrapped = audio.clone();
    wrapped["url"] = core
        .dispatch("mediaCache:resolve", audio.clone())
        .await
        .unwrap();
    assert!(wrapped["url"].is_string());
    assert_eq!(album.resolve(wrapped.clone()).await, local);
    for track in [audio.clone(), wrapped] {
        assert_eq!(
            core.dispatch("mediaCache:prefetchAudio", track)
                .await
                .unwrap()["status"],
            "skipped"
        );
    }
    for (field, value) in [
        ("sizeBytes", json!(9)),
        ("mediaId", json!("other")),
        ("type", json!("video")),
    ] {
        let mut stale = audio.clone();
        stale[field] = value;
        assert!(album.resolve(stale).await.is_string());
    }
    let path = core.durable_url(local["url"].as_str().unwrap()).unwrap();
    std::fs::write(&path, b"x").unwrap();
    assert!(album.resolve(audio.clone()).await.is_string());
    std::fs::remove_file(path).unwrap();
    assert!(album.resolve(audio.clone()).await.is_string());
    album.assert_no_streams();
}

#[tokio::test]
async fn offline_playback_native_reselection_retains_queue_timer_and_online_position() {
    let album = PlaybackAlbum::new().await;
    let core = &album.core;
    let mut engine = crate::playback::Engine::default();
    let start = json!({"op":"set","revision":1,"tracks":album.tracks[..2],"index":0,
        "repeatMode":"off","autoplay":true,"volume":1.0});
    let remote = engine.apply(core, start, false).await.unwrap();
    let tick = |load: &Value, position: u64| {
        json!({"op":"event","payload":{"event":"time",
        "id":load["id"],"serial":load["serial"],"positionMs":position,"durationMs":10000,"bufferedMs":8000}})
    };
    let initial = engine
        .apply(core, tick(&remote.commands[0], 2300), false)
        .await
        .unwrap();
    assert_eq!(initial.state.unwrap()["bufferedMs"], 8000);
    let play = json!({"op":"play","revision":1,"preferOffline":true});
    assert!(engine
        .apply(core, play.clone(), false)
        .await
        .unwrap()
        .commands
        .is_empty());
    engine.set_track_timer(Some(17)).unwrap();
    album.download().await;
    let selected = engine.apply(core, play.clone(), false).await.unwrap();
    assert_eq!(engine.track_timer(), Some(17));
    assert_eq!(selected.state.unwrap()["offline"], true);
    let load = &selected.commands[0];
    assert_eq!(load["op"], "load");
    assert_eq!(load["positionMs"], 2300);
    assert_eq!(album.read(&load["url"]).await, "calMP3");
    let before_tick = core
        .dispatch("playback:getState", album.tracks[0]["url"].clone())
        .await
        .unwrap();
    assert_eq!(before_tick["positionMs"], 2300);
    assert!(engine
        .apply(core, play, false)
        .await
        .unwrap()
        .commands
        .is_empty());
    let progress = engine
        .apply(core, tick(load, 4100), false)
        .await
        .unwrap()
        .state
        .unwrap();
    assert_eq!(progress["offline"], true);
    assert!(progress.get("bufferedMs").is_none());
    let next = engine
        .apply(core, json!({"op":"next","revision":1}), false)
        .await
        .unwrap();
    assert!(next.state.unwrap().get("offline").is_none());
    let saved = core
        .dispatch("playback:getState", album.tracks[0]["url"].clone())
        .await
        .unwrap();
    assert_eq!(saved["positionMs"], 4100);
    let back = engine
        .apply(core, json!({"op":"previous","revision":1}), false)
        .await
        .unwrap();
    assert_eq!(back.state.unwrap()["offline"], true);
    assert_eq!(back.commands[0]["positionMs"], 4100);
    assert_eq!(album.read(&back.commands[0]["url"]).await, "calMP3");
    album.assert_no_streams();
}

#[tokio::test]
async fn offline_playback_never_crosses_a_source_account_or_revoked_grant() {
    let album = PlaybackAlbum::new().await;
    album.download().await;
    let core = &album.core;
    let track = &album.tracks[0];
    let grant = |root: &Root| {
        let url = format!("{}/api/media/stream/a", root.base);
        let work = root.work_key("42");
        database(core)
            .unwrap()
            .execute(
                "INSERT INTO kikoeru_resources(scope,digest,work_id) VALUES (?1,?2,?3)",
                rusqlite::params![root.scope(), &root.resource_digest(&url)[..], work],
            )
            .unwrap();
        let mut same = track.clone();
        same["workId"] = json!(work);
        same["mediaId"] = json!(format!("kikoeru:root-{}:media:a", root.id));
        same["url"] = json!(url);
        same
    };
    let asmr = {
        let db = database(core).unwrap();
        let other = library::upsert_remote(&db, MIRRORS[0], "ASMR", true).unwrap();
        Root::from_db(&db, other["id"].as_u64().unwrap()).unwrap()
    };
    let other = grant(&asmr);
    assert!(album.resolve(other).await.is_string());
    assert_eq!(album.resolve(track.clone()).await["offline"], true);
    let changed = {
        let db = database(core).unwrap();
        db.execute(
            "INSERT INTO kikoeru_accounts VALUES (?1,'other',x'01')",
            [&album.site.base],
        )
        .unwrap();
        let id = db
            .query_row(
                "SELECT id FROM library_roots WHERE path=?",
                [&album.site.base],
                |r| r.get(0),
            )
            .unwrap();
        Root::from_db(&db, id).unwrap()
    };
    let mut stale = track.clone();
    stale["preferOffline"] = json!(true);
    assert!(core.dispatch("mediaCache:resolve", stale).await.is_err());
    let mut engine = crate::playback::Engine::default();
    let mut start = json!({"op":"set","revision":1,"tracks":[track],"index":0,
        "repeatMode":"off","autoplay":true,"volume":1.0});
    let denied = engine.apply(core, start.clone(), false).await.unwrap();
    assert_eq!(denied.state.unwrap()["code"], "permission");
    let same = grant(&changed);
    assert_eq!(&same, track);
    assert!(album.resolve(same).await.is_string());
    start["revision"] = json!(2);
    let replay = engine.apply(core, start, false).await.unwrap();
    assert_eq!(replay.commands[0]["op"], "load");
    assert!(replay.state.unwrap().get("offline").is_none());
    album.assert_no_streams();
}

#[tokio::test]
async fn offline_size_uses_a_single_byte_range_when_head_is_unavailable() {
    let site = Site::new(|req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/tracks/8" => Json(json!([
            {"type":"audio","title":"01.wav","hash":"a","mediaDownloadUrl":"/api/media/audio"},
            {"type":"text","title":"01.lrc","hash":"b","mediaDownloadUrl":"/api/media/subtitle"},
            {"type":"audio","title":"02.wav","hash":"c","mediaDownloadUrl":"/api/media/invalid"},
            {"type":"audio","title":"03.wav","hash":"d","mediaDownloadUrl":"/api/media/get-only"},
            {"type":"image","title":"04.jpg","hash":"e","mediaDownloadUrl":"/api/media/image"}
        ]))
        .into_response(),
        "/api/media/subtitle" if req.method == Method::HEAD => StatusCode::OK.into_response(),
        "/api/media/get-only" if req.method == Method::HEAD => {
            StatusCode::FORBIDDEN.into_response()
        }
        "/api/media/image" if req.method == Method::HEAD => StatusCode::NOT_FOUND.into_response(),
        _ if req.method == Method::HEAD => StatusCode::METHOD_NOT_ALLOWED.into_response(),
        "/api/media/audio" | "/api/media/get-only" => (
            StatusCode::PARTIAL_CONTENT,
            [(header::CONTENT_RANGE, "bytes 0-0/25783060")],
            "a",
        )
            .into_response(),
        "/api/media/subtitle" => "b".repeat(1555).into_response(),
        "/api/media/image" => axum::response::Html("not an image").into_response(),
        "/api/media/invalid" => (
            StatusCode::PARTIAL_CONTENT,
            [(header::CONTENT_RANGE, "bytes 2-2/9999")],
            "x",
        )
            .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    let root = library::upsert_remote(&database(&core).unwrap(), &site.base, "test", false)
        .unwrap()["id"]
        .as_u64()
        .unwrap();
    let file = |name: &str, id: &str| json!({"relativePath":name,"id":format!("kikoeru:root-{root}:{id}")});
    let input = json!({"op":"sizes","requestId":1,"workId":format!("kikoeru:root-{root}:8"),"upstreamId":"8",
        "selected":[file("01.wav","media:a"),file("01.lrc","subtitle:b"),file("02.wav","media:c"),
                    file("03.wav","media:d"), file("04.jpg","media:e")]});
    let sizes = core.dispatch("library:offline", input).await.unwrap();
    let rows = sizes.as_array().unwrap();
    assert_eq!(rows.len(), 3, "{rows:?}");
    assert!(rows
        .iter()
        .any(|r| r["relativePath"] == "03.wav" && r["sizeBytes"] == 25783060));
    assert!(rows
        .iter()
        .any(|r| r["relativePath"] == "01.wav" && r["sizeBytes"] == 25783060));
    assert!(rows
        .iter()
        .any(|r| r["relativePath"] == "01.lrc" && r["sizeBytes"] == 1555));
    let calls = site.calls();
    let reads: Vec<_> = calls
        .iter()
        .filter(|c| c.method == Method::GET && c.path.starts_with("/api/media/"))
        .collect();
    assert_eq!(reads.len(), 5);
    assert!(reads.iter().all(|c| c.range == "bytes=0-0"));
    assert!(!temp.path().join("imports/KumaOffline").exists());
}

#[tokio::test]
async fn offline_size_allows_slow_queued_files_and_a_stalled_head() {
    // Nine files at four concurrent reads exceed the former six-second batch limit.
    let site = Site::new_async(|req| async move {
        let track = |i: usize| {
            json!({"type":"audio","title":format!("{i}.wav"),
            "hash":i.to_string(),"mediaDownloadUrl":format!("/api/media/{i}")})
        };
        match req.path.as_str() {
            "/api/health" => "OK".into_response(),
            "/api/tracks/8" => Json((0..9).map(track).collect::<Vec<_>>()).into_response(),
            "/api/media/0" if req.method == Method::HEAD => std::future::pending().await,
            "/api/media/0" if req.range == "bytes=0-0" => "x".repeat(2048).into_response(),
            _ if req.method == Method::HEAD => {
                tokio::time::sleep(std::time::Duration::from_millis(2100)).await;
                ([(header::CONTENT_LENGTH, "2048")], "").into_response()
            }
            _ => StatusCode::NOT_FOUND.into_response(),
        }
    })
    .await;
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    let root = library::upsert_remote(&database(&core).unwrap(), &site.base, "test", false)
        .unwrap()["id"]
        .as_u64()
        .unwrap();
    let file = |i| json!({"relativePath":format!("{i}.wav"),"id":format!("kikoeru:root-{root}:media:{i}")});
    let selected = (0..9).map(file).collect::<Vec<_>>();
    let input = json!({"op":"sizes","requestId":1,"workId":format!("kikoeru:root-{root}:8"),
        "upstreamId":"8", "selected":selected});
    let result = core.dispatch("library:offline", input).await.unwrap();
    let rows = result.as_array().unwrap();
    assert_eq!(rows.len(), 9);
    assert!(rows.iter().all(|row| row["sizeBytes"] == 2048));
}

#[tokio::test]
async fn offline_sizes_use_original_headers_without_fetching_media_or_creating_an_album() {
    let site = Site::new(|req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/tracks/8" => Json(json!([
            {"type":"audio","title":"01.wav","hash":"a","size":0,"mediaStreamUrl":"/api/media/preview","mediaDownloadUrl":"/api/media/original"},
            {"type":"text","title":"01.srt","hash":"b","mediaDownloadUrl":"/api/media/subtitle"},
            {"type":"audio","title":"02.wav","hash":"c","sizeBytes":"0","fileSize":"725","mediaStreamUrl":"/api/media/already"},
            {"type":"audio","title":"03.wav","hash":"d","size":"9007199254740992","mediaStreamUrl":"/api/media/error"},
            {"type":"image","title":"04.jpg","hash":"e","mediaStreamUrl":"/api/media/unselected"}
        ])).into_response(),
        "/api/media/original" => ([(header::CONTENT_TYPE,"audio/wav"), (header::CONTENT_LENGTH,"37434162")], "").into_response(),
        "/api/media/subtitle" => ([(header::CONTENT_TYPE,"text/plain"), (header::CONTENT_LENGTH,"1768")], "").into_response(),
        "/api/media/error" => axum::response::Html("error").into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }).await;
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    let root = library::upsert_remote(&database(&core).unwrap(), &site.base, "test", false)
        .unwrap()["id"]
        .as_u64()
        .unwrap();
    let file = |name: &str, id: &str| json!({"relativePath":name,"id":format!("kikoeru:root-{root}:{id}")});
    let mut input = json!({"op":"sizes","requestId":1,"workId":format!("kikoeru:root-{root}:8"),"upstreamId":"8",
        "selected":[file("01.wav","media:a"),file("01.srt","subtitle:b"),file("02.wav","media:c"),file("03.wav","media:d")]});
    let channel = "library:offline";
    let sizes = core.dispatch(channel, input.clone()).await.unwrap();
    let result = sizes.as_array().unwrap();
    assert_eq!(result.len(), 3);
    for (index, expected) in [37434162, 1768, 725].into_iter().enumerate() {
        let mut row = input["selected"][index].clone();
        row["sizeBytes"] = json!(expected);
        assert!(result.contains(&row), "{result:?}");
    }
    assert!(!temp.path().join("imports/KumaOffline").exists());
    input["requestId"] = json!(2);
    input["selected"][0]["id"] = json!("stale");
    assert!(core.dispatch(channel, input).await.is_err());
    let calls = site.calls();
    let mut media = calls
        .iter()
        .filter(|call| call.path.starts_with("/api/media/"))
        .map(|call| {
            assert_eq!(call.method, Method::HEAD);
            call.path.as_str()
        })
        .collect::<Vec<_>>();
    media.sort_unstable();
    assert_eq!(
        media,
        [
            "/api/media/error",
            "/api/media/original",
            "/api/media/subtitle"
        ]
    );
}

#[tokio::test]
async fn offline_size_check_aborts_pending_heads_and_ignores_late_commands() {
    let site = Site::new_async(|req| async move {
        match req.path.as_str() {
            "/api/health" => "OK".into_response(),
            "/api/tracks/8" => Json(json!([{"type":"audio","title":"01.wav","hash":"a","mediaDownloadUrl":"/api/media/slow"}])).into_response(),
            "/api/media/slow" => std::future::pending().await,
            _ => StatusCode::NOT_FOUND.into_response(),
        }
    }).await;
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    let root = library::upsert_remote(&database(&core).unwrap(), &site.base, "test", false)
        .unwrap()["id"]
        .as_u64()
        .unwrap();
    let channel = "library:offline";
    let input = json!({"op":"sizes","requestId":2,"workId":format!("kikoeru:root-{root}:8"),"upstreamId":"8",
        "selected":[{"relativePath":"01.wav","id":format!("kikoeru:root-{root}:media:a")}]});
    let pending = tokio::spawn({
        let core = core.clone();
        let input = input.clone();
        async move { core.dispatch(channel, input).await }
    });
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while !site.calls().iter().any(|call| call.method == Method::HEAD) {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    core.dispatch(channel, json!({"op":"cancelSizes","requestId":2}))
        .await
        .unwrap();
    assert_eq!(
        tokio::time::timeout(std::time::Duration::from_secs(1), pending)
            .await
            .unwrap()
            .unwrap()
            .unwrap(),
        json!([])
    );
    assert_eq!(core.dispatch(channel, input).await.unwrap(), json!([]));
    assert_eq!(
        site.calls()
            .iter()
            .filter(|call| call.method == Method::HEAD)
            .count(),
        1
    );
}

fn cover_png() -> Bytes {
    let mut png = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(45, 30)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    Bytes::from(png.into_inner())
}

#[tokio::test]
async fn selective_offline_survives_restart_and_clear_without_server() {
    // Keep the repeated dispatch futures off the Windows debug test stack.
    async fn offline(core: &Arc<Core>, payload: Value) -> Result<Value, String> {
        Box::pin(core.dispatch("library:offline", payload)).await
    }

    let encoded = cover_png();
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        path if path.starts_with("/api/works") => Json(json!({"works":[{"id":42,"title":"雨夜"}]})).into_response(),
        "/api/work/42" => Json(json!({"id":42,"title":"雨夜","language":"zh-CN","circle":{"name":"雨音社"},
            "tags":[{"name":"自然音"},{"name":"睡前"}],"vas":[{"name":"小雨"}],"release":"2026-12-31",
            "memo":{"totalDuration":72.5},"work_type":"SOU","mainCoverUrl":"https://example.org/private"})).into_response(),
        "/api/cover/42" => ([(header::CONTENT_TYPE,"image/png")], encoded.clone()).into_response(),
        "/api/tracks/42" => Json(json!([
            {"type":"folder","title":"MP3 无SE","children":[
                {"type":"audio","title":"雨声.mp3","hash":"42/1","duration":7,"size":8,"mediaStreamUrl":"/api/media/stream/42/1","mediaDownloadUrl":"/api/media/download/42/1"},
                {"type":"text","title":"雨声.lrc","hash":"42/2","mediaDownloadUrl":"/api/media/download/42/2"}
            ]},
            {"type":"folder","title":"WAV 含SE","children":[
                {"type":"audio","title":"雨声.wav","hash":"42/3","mediaStreamUrl":"/api/media/stream/42/3"}
            ]},
            {"type":"video","title":"试播.mp4","hash":"42/4","size":16,"mediaStreamUrl":"/api/media/stream/42/4"}
        ])).into_response(),
        "/api/media/download/42/1" => ([(header::CONTENT_TYPE,"audio/mpeg")],"abcd1234").into_response(),
        "/api/media/download/42/2" => "[00:01.00]雨声".into_response(),
        "/api/media/stream/42/4" => "short".into_response(),
        _=>StatusCode::NOT_FOUND.into_response(),
    }).await;
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let root =
        library::upsert_remote(&database(&core).unwrap(), &site.base, "test", false).unwrap();
    let page = core
        .dispatch("kikoeru:listWorks", json!({"rootId":root["id"]}))
        .await
        .unwrap();
    let cover = page["items"][0]["coverPath"].as_str().unwrap();
    let stable = format!("kikoeru:root-{}:42", root["id"]);
    let select = |id: &str, path: &str| json!({"id":format!("kikoeru:root-{}:{id}",root["id"]),"relativePath":path});
    let music = select("media:42%2F1", "MP3 无SE/雨声.mp3");
    let lyrics = select("subtitle:42%2F2", "MP3 无SE/雨声.lrc");
    let download = |selected: Value| {
        json!({"op":"download","workId":stable,"upstreamId":"42","title":"雨夜",
            "metadataPending":true,"metadataJson":{"workType":"SOU"},
            "creator":"User","rjCode":"RJ000042","coverPath":cover,"selected":selected})
    };
    for input in [
        json!([]),
        json!([lyrics]),
        json!([music, music]),
        json!([select("media:42%2F1", "../changed.mp3")]),
        json!([select("media:42%2F4", "试播.mp4")]),
    ] {
        assert!(offline(&core, download(input)).await.is_err());
    }
    let res = offline(&core, download(json!([music, lyrics])))
        .await
        .unwrap();
    assert_eq!(res["added"], 2);
    assert_eq!(res["coverSaved"], true);
    let id = res["id"].clone();
    let repeat = offline(&core, download(json!([music]))).await.unwrap();
    assert_eq!(repeat["added"], 0);
    assert_eq!(repeat["coverSaved"], false);
    assert_eq!(
        site.calls()
            .iter()
            .filter(|r| r.path == "/api/cover/42")
            .count(),
        1
    );
    assert_eq!(
        site.calls()
            .iter()
            .filter(|r| r.path.ends_with("download/42/1"))
            .count(),
        1
    );
    assert!(!site.calls().iter().any(|r| r.path.ends_with("stream/42/3")));
    let items = offline(&core, json!({"op":"list","workId":stable}))
        .await
        .unwrap();
    assert_eq!(items["albums"][0]["files"].as_array().unwrap().len(), 2);
    assert_eq!(items["albums"][0]["work"]["id"], id);
    let saved = &items["albums"][0];
    assert_eq!(saved["work"]["imageCount"], 0);
    assert_eq!(saved["work"]["language"], "zh");
    assert_eq!(saved["work"]["sourceType"], "local");
    let metadata = &saved["work"]["metadataJson"];
    assert_eq!(metadata["circle"], "雨音社");
    assert_eq!(metadata["genres"], json!(["自然音", "睡前"]));
    assert_eq!(metadata["voiceActors"], json!(["小雨"]));
    assert_eq!(metadata["release"], "2026-12-31");
    assert_eq!(metadata["durationMs"], 72500);
    assert_eq!(metadata["work_type"], "SOU");
    assert!(!metadata.to_string().contains("example.org"));
    let path = core
        .durable_url(saved["work"]["coverPath"].as_str().unwrap())
        .unwrap();
    let artwork = std::fs::read(&path).unwrap();
    assert_eq!(saved["coverBytes"], artwork.len());
    let total = artwork.len() + 8 + "[00:01.00]雨声".len();
    for verify in [false, true] {
        let summary = offline(&core, json!({"op":"summary","verify":verify}))
            .await
            .unwrap();
        assert_eq!(summary[0]["fileCount"], 2);
        assert_eq!(summary[0]["sizeBytes"], total);
        assert_eq!(summary[0]["work"]["coverPath"], saved["work"]["coverPath"]);
    }
    assert!(items["availableBytes"].as_u64().unwrap() > 0);
    assert_eq!(
        core.dispatch("library:listRoots", json!({"checkReachability":false}))
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        1
    );
    // Repair just the thumbnail. Even when all media is already saved, this
    // must work without requesting a new manifest or another copy of a track.
    std::fs::remove_file(&path).unwrap();
    let mut repair = download(json!([]));
    repair["coverOnly"] = json!(true);
    let prior = site.calls().len();
    let repaired = offline(&core, repair).await.unwrap();
    assert_eq!(repaired["added"], 0);
    assert_eq!(repaired["coverSaved"], true);
    assert!(site.calls()[prior..]
        .iter()
        .all(|req| req.path == "/api/cover/42"));
    let updated = offline(&core, json!({"op":"summary"})).await.unwrap();
    let path = core
        .durable_url(updated[0]["work"]["coverPath"].as_str().unwrap())
        .unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), artwork);
    let address = site.base.clone();
    drop(site);
    assert_eq!(
        core.dispatch("kikoeru:removeConnection", json!({"serverUrl":address}))
            .await
            .unwrap(),
        json!([])
    );
    drop(core);
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    core.dispatch("mediaCache:clear", Value::Null)
        .await
        .unwrap();
    let album = offline(&core, json!({"op":"list"})).await.unwrap();
    assert_eq!(album["albums"][0]["work"]["title"], "雨夜");
    assert_eq!(&album["albums"][0]["work"]["metadataJson"], metadata);
    let cover_url = album["albums"][0]["work"]["coverPath"].as_str().unwrap();
    let bytes = core
        .http
        .get(cover_url)
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert_eq!(bytes.as_ref(), artwork.as_slice());
    let image = image::load_from_memory(&bytes).unwrap();
    assert_eq!((image.width(), image.height()), (45, 30));
    let detail = core
        .dispatch("library:workFiles", id.clone())
        .await
        .unwrap();
    let track = &detail["mediaFiles"][0];
    assert_eq!(track["relativePath"], "MP3 无SE/雨声.mp3");
    assert_eq!(
        track["matchedSubtitle"]["relativePath"],
        "MP3 无SE/雨声.lrc"
    );
    let bytes = core
        .http
        .get(track["url"].as_str().unwrap())
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert_eq!(&bytes[..], b"abcd1234");
    let lines = core
        .dispatch(
            "subtitle:parse",
            json!({"path":track["matchedSubtitle"]["path"]}),
        )
        .await
        .unwrap();
    assert_eq!(lines[0]["sourceText"], "雨声");
    std::fs::write(track["matchedSubtitle"]["path"].as_str().unwrap(), b"x").unwrap();
    let damaged = core
        .dispatch("library:workFiles", id.clone())
        .await
        .unwrap();
    assert_eq!(damaged["subtitleFiles"], json!([]));
    assert!(damaged["mediaFiles"][0]["matchedSubtitle"].is_null());
    let album = offline(&core, json!({"op":"list"})).await.unwrap();
    assert_eq!(album["albums"][0]["work"]["hasSubtitles"], false);
    assert_eq!(album["albums"][0]["files"][1]["missing"], true);
    let remove = |path: &str| json!({"op":"remove","id":id,"paths":[path]});
    assert!(offline(&core, remove("../other.mp3")).await.is_err());
    offline(&core, remove("MP3 无SE/雨声.lrc")).await.unwrap();
    let partial = offline(&core, json!({"op":"summary"})).await.unwrap();
    assert_eq!(partial[0]["work"]["coverPath"], cover_url);
    assert_eq!(partial[0]["work"]["language"], "zh");
    assert_eq!(&partial[0]["work"]["metadataJson"], metadata);
    assert_eq!(std::fs::read(&path).unwrap(), artwork);
    assert!(core
        .dispatch("library:workFiles", id.clone())
        .await
        .unwrap()["mediaFiles"][0]["matchedSubtitle"]
        .is_null());
    offline(&core, remove("MP3 无SE/雨声.mp3")).await.unwrap();
    assert!(!std::path::Path::new(track["path"].as_str().unwrap()).exists());
    assert!(!std::path::Path::new(&path).exists());
    assert!(core.durable_url(cover_url).is_none());
    assert_eq!(
        offline(&core, json!({"op":"list"})).await.unwrap()["albums"],
        json!([])
    );
}

#[tokio::test]
async fn offline_metadata_repairs_only_the_original_account_and_preserves_local_edits() {
    let site = Site::new(|req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/work/7" => Json(json!({"id":7,"language":"en","tags":[{"name":"在线标签"}],
            "vas":[{"name":"配音"}],"duration":6})).into_response(),
        "/api/tracks/7" => Json(json!([
            {"type":"audio","title":"1.mp3","hash":"a","duration":2,"mediaStreamUrl":"/api/media/one"},
            {"type":"audio","title":"2.mp3","hash":"b","duration":4,"mediaStreamUrl":"/api/media/two"}
        ])).into_response(),
        "/api/media/one" => "done".into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }).await;
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let root = library::upsert_remote(&database(&core).unwrap(), &site.base, "NAS", false).unwrap();
    let prefix = format!("kikoeru:root-{}:", root["id"]);
    let call = |payload| core.dispatch("library:offline", payload);
    let result = call(
        json!({"op":"download","workId":format!("{prefix}7"),"upstreamId":"7",
        "title":"原名","language":"zh","metadataJson":{"genres":["睡前"],"localTitleOverride":true,
            "mediaStreamUrl":"private","workType":"MNG"},
        "selected":[{"id":format!("{prefix}media:a"),"relativePath":"1.mp3"}]}),
    )
    .await
    .unwrap();
    let id = &result["id"];
    let cards = call(json!({"op":"summary"})).await.unwrap();
    let work = &cards[0]["work"];
    assert_eq!(work["language"], "zh");
    assert_eq!(work["audioCount"], 1);
    assert_eq!(
        work["metadataJson"],
        json!({"genres":["睡前"],"workType":"MNG",
        "durationMs":6000,"offlineMetadata":true})
    );
    assert!(!site.calls().iter().any(|r| r.path == "/api/work/7"));
    {
        let db = database(&core).unwrap();
        db.execute("UPDATE works SET language='unknown',title='我的标题',metadata_json=? WHERE stable_id=?",
            params![json!({"localTitleOverride":true,"localGenresOverride":true,"genres":["我的标签"]}).to_string(),id.as_str()]).unwrap();
        db.execute(
            "INSERT INTO kikoeru_accounts VALUES (?1,'other',x'01')",
            [&site.base],
        )
        .unwrap();
    }
    let repair = json!({"op":"repairMetadata"});
    assert_eq!(call(repair.clone()).await.unwrap(), json!([]));
    let before = site.calls().len();
    database(&core)
        .unwrap()
        .execute("DELETE FROM kikoeru_accounts", [])
        .unwrap();
    let updates = call(repair.clone()).await.unwrap();
    assert_eq!(&updates[0]["id"], id);
    assert_eq!(updates[0]["language"], "en");
    assert_eq!(updates[0]["metadataJson"]["voiceActors"], json!(["配音"]));
    assert_eq!(updates[0]["metadataJson"]["durationMs"], 6000);
    assert_eq!(updates[0]["metadataJson"]["genres"], json!(["我的标签"]));
    assert_eq!(call(repair).await.unwrap(), json!([]));
    assert_eq!(
        site.calls()[before..]
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        vec!["/api/work/7"]
    );
    let cards = call(json!({"op":"summary","verify":true})).await.unwrap();
    assert_eq!(cards[0]["work"]["title"], "我的标题");
    assert_eq!(cards[0]["work"]["metadataJson"], updates[0]["metadataJson"]);
}

#[tokio::test]
async fn offline_cancel_keeps_complete_files_and_retries_in_manifest_order() {
    let site = Site::new(|req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        path if path.starts_with("/api/works") => {
            Json(json!({"works":[{"id":7,"title":"雨夜"}]})).into_response()
        }
        "/api/cover/7" => ([(header::CONTENT_TYPE, "image/png")], "broken").into_response(),
        "/api/tracks/7" => Json(json!([
            {"type":"image","title":"cover.jpg","hash":"i","size":37,"mediaDownloadUrl":"/api/media/image"},
            {"type":"audio","title":"01.mp3","hash":"a","mediaStreamUrl":"/api/media/one"},
            {"type":"audio","title":"02.mp3","hash":"b","mediaStreamUrl":"/api/media/two"},
            {"type":"audio","title":"03.mp3","hash":"c","mediaStreamUrl":"/api/media/slow"}
        ]))
        .into_response(),
        "/api/media/one" | "/api/media/two" => "done".into_response(),
        "/api/media/slow" => axum::body::Body::from_stream(async_stream::stream! {
            yield Ok::<_,std::io::Error>(Bytes::from_static(b"partial"));
            std::future::pending::<()>().await;
        })
        .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let root = library::upsert_remote(&database(&core).unwrap(), &site.base, "test", false)
        .unwrap()["id"]
        .as_u64()
        .unwrap();
    // A missing or unreadable default cover must not interrupt audio transfers.
    core.dispatch("kikoeru:listWorks", json!({"rootId":root}))
        .await
        .unwrap();
    let work = format!("kikoeru:root-{root}:7");
    let file = |order: u8, hash: &str| json!({"relativePath":format!("0{order}.mp3"),"id":format!("kikoeru:root-{root}:media:{hash}")});
    let download = |selected: Value| json!({"op":"download","workId":work,"upstreamId":"7","title":"雨夜","selected":selected});
    let action = "library:offline";
    let image = json!({"relativePath":"cover.jpg","id":format!("kikoeru:root-{root}:media:i")});
    let start = download(json!([image, file(3, "c"), file(2, "b")]));
    let handle = tokio::spawn({
        let core = core.clone();
        async move { core.dispatch(action, start).await }
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let status = core
                .dispatch(action, json!({"op":"progress"}))
                .await
                .unwrap();
            if status["completed"] == 1 && status["bytes"] == 11 {
                assert_eq!(status["fileBytes"], 7);
                assert_eq!(status["relativePath"], "03.mp3");
                assert_eq!(status["total"], 3);
                assert!(status["fileSize"].is_null());
                // The fresh plan only includes public progress fields, in
                // actual transfer order. The first size was initially unknown.
                assert_eq!(
                    status["files"],
                    json!([
                        {"relativePath":"02.mp3","sizeBytes":4},
                        {"relativePath":"03.mp3","sizeBytes":null},
                        {"relativePath":"cover.jpg","sizeBytes":37}
                    ])
                );
                let poll = |id: Value, n: usize| {
                    core.dispatch(
                        action,
                        json!({"op":"progress","knownJobId":id,"knownCompleted":n}),
                    )
                };
                let id = &status["jobId"];
                assert!(id.is_string());
                let delta = poll(id.clone(), 0).await.unwrap();
                assert_eq!(delta["completedSizes"], json!([4]));
                assert!(delta.get("files").is_none());
                let same = poll(id.clone(), 1).await.unwrap();
                assert!(same.get("files").is_none() && same.get("completedSizes").is_none());
                assert_eq!(poll(json!("previous"), 1).await.unwrap(), status);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(core
        .dispatch(action, download(json!([file(1, "a")])))
        .await
        .is_err());
    core.dispatch(action, json!({"op":"cancel","workId":work}))
        .await
        .unwrap();
    let result = handle.await.unwrap().unwrap();
    assert_eq!(result["cancelled"], true);
    assert_eq!(result["added"], 1);
    assert!(core
        .dispatch(action, json!({"op":"progress"}))
        .await
        .unwrap()
        .is_null());
    let id = &result["id"];
    let album_dir = dir.path().join("imports/KumaOffline");
    assert_eq!(std::fs::read_dir(&album_dir).unwrap().count(), 1);
    let retry = core
        .dispatch(action, download(json!([file(1, "a")])))
        .await
        .unwrap();
    assert_eq!(retry["added"], 1);
    assert_eq!(retry["coverSaved"], false);
    assert!(site.calls().iter().any(|req| req.path == "/api/cover/7"));
    let mut repair = download(json!([]));
    repair["coverOnly"] = json!(true);
    assert!(core.dispatch(action, repair).await.is_err());
    let detail = core
        .dispatch("library:workFiles", id.clone())
        .await
        .unwrap();
    assert_eq!(detail["mediaFiles"][0]["relativePath"], "01.mp3");
    assert_eq!(detail["mediaFiles"][1]["relativePath"], "02.mp3");
    let path = std::path::Path::new(detail["mediaFiles"][1]["path"].as_str().unwrap());
    let pending = album_dir.join(format!(
        ".kuma-remove-{}",
        path.file_name().unwrap().to_str().unwrap()
    ));
    std::fs::rename(path, &pending).unwrap();
    let partial = album_dir.join(".kuma-part-abcd");
    std::fs::write(&partial, b"truncated").unwrap();
    drop(core);
    let core = Core::open(dir.path().into()).unwrap();
    assert!(path.is_file() && !pending.exists() && !partial.exists());
    std::fs::remove_file(path).unwrap();
    let info = core.dispatch(action, json!({"op":"list"})).await.unwrap();
    assert_eq!(info["albums"][0]["files"][1]["missing"], true);
    assert_eq!(info["albums"][0]["work"]["audioCount"], 1);
    let remaining = core
        .dispatch("library:workFiles", id.clone())
        .await
        .unwrap();
    assert_eq!(remaining["mediaFiles"].as_array().unwrap().len(), 1);
    assert_eq!(remaining["mediaFiles"][0]["relativePath"], "01.mp3");
    // Both tracks go missing, but only the second is selected for repair.
    std::fs::remove_file(remaining["mediaFiles"][0]["path"].as_str().unwrap()).unwrap();
    let retry = core
        .dispatch(action, download(json!([file(2, "b")])))
        .await
        .unwrap();
    assert_eq!(retry["added"], 1);
    let partial = core.dispatch(action, json!({"op":"list"})).await.unwrap();
    let files = &partial["albums"][0]["files"];
    assert_eq!(files.as_array().unwrap().len(), 2);
    assert_eq!(files[0]["relativePath"], "01.mp3");
    assert_eq!(files[0]["missing"], true);
    assert_eq!(files[1]["missing"], false);
    assert_eq!(partial["albums"][0]["work"]["audioCount"], 1);
    let finish = core
        .dispatch(action, download(json!([file(1, "a"), file(2, "b")])))
        .await
        .unwrap();
    assert_eq!(finish["added"], 1);
    let repaired = core
        .dispatch("library:workFiles", id.clone())
        .await
        .unwrap();
    assert_eq!(repaired["mediaFiles"][1]["relativePath"], "02.mp3");
    assert_eq!(std::fs::read_dir(&album_dir).unwrap().count(), 2);
}

#[derive(Clone, Copy, PartialEq)]
enum Interrupt {
    Cancel,
    Disconnect,
    Reject,
    BeforeFirst,
    SlowCover,
    RemoveSource,
}

async fn interrupted_album(cause: Interrupt) {
    use std::time::Duration;
    use tokio::{sync::Notify, time::timeout};
    use Interrupt::*;

    let cut = Arc::new(Notify::new());
    let disconnect = cut.clone();
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        path if path.starts_with("/api/works") => {
            Json(json!({"works":[{"id":7,"title":"雨夜"}]})).into_response()
        }
        "/api/tracks/7" => Json(json!([
            {"type":"audio","title":"1.mp3","hash":"1","mediaStreamUrl":"/api/media/1"},
            {"type":"audio","title":"2.mp3","hash":"2","mediaStreamUrl":"/api/media/2"}
        ]))
        .into_response(),
        "/api/cover/7" if cause != SlowCover => (
            [
                (header::CONTENT_TYPE, "image/png"),
                (header::CACHE_CONTROL, "max-age=600"),
            ],
            cover_png(),
        )
            .into_response(),
        "/api/media/1" if cause != BeforeFirst => "done".into_response(),
        "/api/media/2" if cause == Reject => StatusCode::NOT_FOUND.into_response(),
        "/api/cover/7" | "/api/media/1" | "/api/media/2" => {
            let disconnect = disconnect.clone();
            axum::body::Body::from_stream(async_stream::stream! {
                yield Ok(Bytes::from_static(b"partial"));
                disconnect.notified().await;
                yield Err(std::io::Error::from(std::io::ErrorKind::ConnectionReset));
            })
            .into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    core.start_media().await.unwrap();
    let root =
        library::upsert_remote(&database(&core).unwrap(), &site.base, "test", false).unwrap();
    let page = core
        .dispatch("kikoeru:listWorks", json!({"rootId":root["id"]}))
        .await
        .unwrap();
    let card = &page["items"][0];
    let selected = [1,2].map(|n| json!({"relativePath":format!("{n}.mp3"),"id":format!("kikoeru:root-{}:media:{n}",root["id"])}));
    let action = "library:offline";
    let input = json!({"op":"download","workId":card["id"],"upstreamId":"7","title":"雨夜","coverPath":card["coverPath"],"selected":selected});
    let task = tokio::spawn({
        let core = core.clone();
        async move { core.dispatch(action, input).await }
    });
    if cause != Reject {
        // Wait for an actual partial file, not a wall-clock delay. A second
        // cached read waits for the original cover response to finish.
        timeout(Duration::from_secs(5), async {
            loop {
                let status = core
                    .dispatch(action, json!({"op":"progress"}))
                    .await
                    .unwrap();
                if status["bytes"] == (if cause == BeforeFirst { 7 } else { 11 })
                    && site.calls().iter().any(|c| c.path == "/api/cover/7")
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            if cause != SlowCover {
                core.read_work_image(card["coverPath"].as_str().unwrap())
                    .await
                    .unwrap();
            }
        })
        .await
        .unwrap();
        match cause {
            Disconnect => cut.notify_one(),
            RemoveSource => {
                core.dispatch("kikoeru:removeConnection", json!({"serverUrl":site.base}))
                    .await
                    .unwrap();
            }
            _ => {
                core.dispatch(action, json!({"op":"cancel","workId":card["id"]}))
                    .await
                    .unwrap();
            }
        }
    }
    let result = timeout(Duration::from_secs(2), task)
        .await
        .unwrap()
        .unwrap();
    let covered = matches!(cause, Cancel | Disconnect | Reject);
    match cause {
        Disconnect => assert!(result.unwrap_err().contains("下载中断")),
        Reject => assert!(result.is_err()),
        _ => {
            let result = result.unwrap();
            assert_eq!(result["cancelled"], true);
            assert_eq!(result["added"], usize::from(cause != BeforeFirst));
            assert_eq!(result["coverSaved"], covered);
        }
    }
    assert_eq!(
        site.calls()
            .iter()
            .filter(|c| c.path == "/api/cover/7")
            .count(),
        1
    );
    let list = core.dispatch(action, json!({"op":"list"})).await.unwrap();
    let albums = list["albums"].as_array().unwrap();
    let files = std::fs::read_dir(dir.path().join("imports/KumaOffline"))
        .unwrap()
        .count();
    if cause == BeforeFirst {
        assert!(albums.is_empty());
        assert_eq!(files, 0);
        return;
    }
    assert_eq!(files, 1 + usize::from(covered));
    assert_eq!(albums.len(), 1);
    assert_eq!(albums[0]["files"].as_array().unwrap().len(), 1);
    assert_eq!(albums[0]["files"][0]["relativePath"], "1.mp3");
    assert_eq!(albums[0]["files"][0]["missing"], false);
    let path = &albums[0]["work"]["coverPath"];
    assert_eq!(path.is_string(), covered);
    if covered {
        let bytes = std::fs::read(core.durable_url(path.as_str().unwrap()).unwrap()).unwrap();
        assert_eq!(albums[0]["coverBytes"], bytes.len());
        assert_eq!(image::load_from_memory(&bytes).unwrap().width(), 45);
    }
}

#[tokio::test]
async fn offline_cancel_retains_completed_track_and_cover() {
    interrupted_album(Interrupt::Cancel).await;
}

#[tokio::test]
async fn offline_disconnect_retains_completed_track_and_cover() {
    interrupted_album(Interrupt::Disconnect).await;
}

#[tokio::test]
async fn offline_rejected_download_retains_completed_track_and_cover() {
    interrupted_album(Interrupt::Reject).await;
}

#[tokio::test]
async fn offline_cancel_never_creates_empty_albums_or_waits_for_network() {
    interrupted_album(Interrupt::BeforeFirst).await;
    interrupted_album(Interrupt::SlowCover).await;
    interrupted_album(Interrupt::RemoveSource).await;
}
