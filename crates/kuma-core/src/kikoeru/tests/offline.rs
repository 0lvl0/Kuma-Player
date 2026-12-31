use super::*;

#[tokio::test]
async fn selective_offline_survives_restart_and_clear_without_server() {
    let site = Site::new(|req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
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
    let stable = format!("kikoeru:root-{}:42", root["id"]);
    let select = |id: &str, path: &str| json!({"id":format!("kikoeru:root-{}:{id}",root["id"]),"relativePath":path});
    let music = select("media:42%2F1", "MP3 无SE/雨声.mp3");
    let lyrics = select("subtitle:42%2F2", "MP3 无SE/雨声.lrc");
    let download = |selected: Value| {
        json!({"op":"download","workId":stable,"upstreamId":"42","title":"雨夜",
            "creator":"User","rjCode":"RJ000042","selected":selected})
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
    let id = res["id"].clone();
    assert_eq!(
        core.dispatch(channel, download(json!([music])))
            .await
            .unwrap()["added"],
        0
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
    drop(site);
    drop(core);
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    core.dispatch("mediaCache:clear", Value::Null)
        .await
        .unwrap();
    let album = core.dispatch(channel, json!({"op":"list"})).await.unwrap();
    assert_eq!(album["albums"][0]["work"]["title"], "雨夜");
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
    assert!(core
        .dispatch("library:workFiles", id.clone())
        .await
        .unwrap()["mediaFiles"][0]["matchedSubtitle"]
        .is_null());
    core.dispatch(channel, remove("MP3 无SE/雨声.mp3"))
        .await
        .unwrap();
    assert!(!std::path::Path::new(track["path"].as_str().unwrap()).exists());
    assert_eq!(
        core.dispatch(channel, json!({"op":"list"})).await.unwrap()["albums"],
        json!([])
    );
}

#[tokio::test]
async fn offline_cancel_keeps_complete_files_and_retries_in_manifest_order() {
    let site = Site::new(|req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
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
    let root = library::upsert_remote(&database(&core).unwrap(), &site.base, "test", false)
        .unwrap()["id"]
        .as_u64()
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
    core.dispatch(action, download(json!([file(1, "a")])))
        .await
        .unwrap();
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
    let retry = core
        .dispatch(action, download(json!([file(2, "b")])))
        .await
        .unwrap();
    assert_eq!(retry["added"], 1);
    let repaired = core
        .dispatch("library:workFiles", id.clone())
        .await
        .unwrap();
    assert_eq!(repaired["mediaFiles"][1]["relativePath"], "02.mp3");
    assert_eq!(std::fs::read_dir(&album_dir).unwrap().count(), 2);
}
