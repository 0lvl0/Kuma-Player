use super::*;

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
    let encoded = cover_png();
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        path if path.starts_with("/api/works") => Json(json!({"works":[{"id":42,"title":"雨夜"}]})).into_response(),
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
            "creator":"User","rjCode":"RJ000042","coverPath":cover,"selected":selected})
    };
    let channel = "library:offline";
    for input in [
        json!([]),
        json!([lyrics]),
        json!([music, music]),
        json!([select("media:42%2F1", "../changed.mp3")]),
        json!([select("media:42%2F4", "试播.mp4")]),
    ] {
        assert!(core.dispatch(channel, download(input)).await.is_err());
    }
    let res = core
        .dispatch(channel, download(json!([music, lyrics])))
        .await
        .unwrap();
    assert_eq!(res["added"], 2);
    assert_eq!(res["coverSaved"], true);
    let id = res["id"].clone();
    let repeat = core
        .dispatch(channel, download(json!([music])))
        .await
        .unwrap();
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
    let items = core
        .dispatch(channel, json!({"op":"list","workId":stable}))
        .await
        .unwrap();
    assert_eq!(items["albums"][0]["files"].as_array().unwrap().len(), 2);
    assert_eq!(items["albums"][0]["work"]["id"], id);
    let saved = &items["albums"][0];
    assert_eq!(saved["work"]["imageCount"], 0);
    let path = core
        .durable_url(saved["work"]["coverPath"].as_str().unwrap())
        .unwrap();
    let artwork = std::fs::read(&path).unwrap();
    assert_eq!(saved["coverBytes"], artwork.len());
    let total = artwork.len() + 8 + "[00:01.00]雨声".len();
    for verify in [false, true] {
        let summary = core
            .dispatch(channel, json!({"op":"summary","verify":verify}))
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
    let repaired = core.dispatch(channel, repair).await.unwrap();
    assert_eq!(repaired["added"], 0);
    assert_eq!(repaired["coverSaved"], true);
    assert!(site.calls()[prior..]
        .iter()
        .all(|req| req.path == "/api/cover/42"));
    let updated = core
        .dispatch(channel, json!({"op":"summary"}))
        .await
        .unwrap();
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
    let album = core.dispatch(channel, json!({"op":"list"})).await.unwrap();
    assert_eq!(album["albums"][0]["work"]["title"], "雨夜");
    let offline = album["albums"][0]["work"]["coverPath"].as_str().unwrap();
    let bytes = core
        .http
        .get(offline)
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
    let album = core.dispatch(channel, json!({"op":"list"})).await.unwrap();
    assert_eq!(album["albums"][0]["work"]["hasSubtitles"], false);
    assert_eq!(album["albums"][0]["files"][1]["missing"], true);
    let remove = |path: &str| json!({"op":"remove","id":id,"paths":[path]});
    assert!(core
        .dispatch(channel, remove("../other.mp3"))
        .await
        .is_err());
    core.dispatch(channel, remove("MP3 无SE/雨声.lrc"))
        .await
        .unwrap();
    let partial = core
        .dispatch(channel, json!({"op":"summary"}))
        .await
        .unwrap();
    assert_eq!(partial[0]["work"]["coverPath"], offline);
    assert_eq!(std::fs::read(&path).unwrap(), artwork);
    assert!(core
        .dispatch("library:workFiles", id.clone())
        .await
        .unwrap()["mediaFiles"][0]["matchedSubtitle"]
        .is_null());
    core.dispatch(channel, remove("MP3 无SE/雨声.mp3"))
        .await
        .unwrap();
    assert!(!std::path::Path::new(track["path"].as_str().unwrap()).exists());
    assert!(!std::path::Path::new(&path).exists());
    assert!(core.durable_url(offline).is_none());
    assert_eq!(
        core.dispatch(channel, json!({"op":"list"})).await.unwrap()["albums"],
        json!([])
    );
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
    let start = download(json!([file(2, "b"), file(3, "c")]));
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
