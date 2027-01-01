use super::*;
use axum::{
    body::{Body, Bytes},
    http::{HeaderMap, Method, Uri},
    response::{IntoResponse, Response},
    Json, Router,
};
use std::{collections::VecDeque, io::Cursor};
use tempfile::TempDir;
use tokio::{net::TcpListener, task::JoinHandle};

const TOKEN: &str = "comic-fixture-bearer-01234567890123456789";
const NAS: &str = "download-fixture-token";
const ID: &str = "RJ01234567";
const SERVER: &str = "https://api.asmr-200.com";
const SUMMARY: &str = "voice-comic-test";

struct Server {
    base: String,
    hits: Arc<Mutex<Vec<Value>>>,
    queue: Arc<Mutex<VecDeque<Response>>>,
    task: JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Server {
    async fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/prefix", listener.local_addr().unwrap());
        let hits = Arc::new(Mutex::new(Vec::<Value>::new()));
        let queue = Arc::new(Mutex::new(VecDeque::<Response>::new()));
        let (requests, replies) = (hits.clone(), queue.clone());
        let router = Router::new().fallback(
            move |method: Method, uri: Uri, headers: HeaderMap, bytes: Bytes| {
                let requests = requests.clone();
                let replies = replies.clone();
                async move {
                    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
                    requests.lock().unwrap().push(json!({
                    "path":uri.to_string(),"method":method.as_str(),"auth":header("authorization"),
                    "confirmEmpty":header("x-kuma-confirm-empty"),
                    "range":header("range"),"body":serde_json::from_slice::<Value>(&bytes).ok()
                }));
                    let response = replies.lock().unwrap().pop_front();
                    response.unwrap_or_else(|| {
                        Response::builder().status(599).body(Body::empty()).unwrap()
                    })
                }
            },
        );
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Server {
            base,
            hits,
            queue,
            task,
        }
    }

    fn reply(&self, response: impl IntoResponse) {
        self.queue
            .lock()
            .unwrap()
            .push_back(response.into_response());
    }

    fn json(&self, value: Value) {
        self.reply(Json(value));
    }

    fn failure(&self, status: u16) {
        self.reply(
            Response::builder()
                .status(status)
                .body(Body::from("private details"))
                .unwrap(),
        );
    }

    fn requests(&self) -> Vec<Value> {
        self.hits.lock().unwrap().clone()
    }

    fn import(&self, core: &Core) {
        import_nas(core, &json!({"serviceUrl":self.base,"token":NAS})).unwrap();
    }

    async fn comic(&self, core: &Arc<Core>) -> Value {
        core.set_setting("voiceComic.enabled", &json!(true))
            .unwrap();
        self.json(json!({"libraryKind":SUMMARY}));
        let result = call(
            core,
            "voiceComic:setup",
            json!({"serviceUrl":self.base,"token":TOKEN}),
        )
        .await;
        assert_eq!(result["connection"]["configured"], true, "{result:?}");
        call(core, "voiceComic:getConfig", Value::Null).await
    }

    async fn catalog(&self, core: &Arc<Core>) -> Value {
        self.json(json!({"libraryKind":SUMMARY}));
        self.json(json!({"items":[work()],"nextCursor":"next&offset=2"}));
        self.json(json!({"items":[],"nextCursor":null}));
        let works = call(core, "voiceComic:listWorks", Value::Null).await;
        assert_eq!(works.as_array().unwrap().len(), 1);
        works[0].clone()
    }
}

fn open(dir: &TempDir) -> Arc<Core> {
    Core::with_key_source(dir.path().to_owned(), || Ok([72; 32])).unwrap()
}

async fn call(core: &Arc<Core>, channel: &str, data: Value) -> Value {
    core.dispatch(channel, data)
        .await
        .unwrap_or_else(|e| panic!("{channel}: {e}"))
}

fn status() -> Value {
    json!({"version":"1.0.0","proxyConfigured":true,"proxyOnline":true,"sourceOnline":true,
      "kikoeruOnline":true,"libraryWritable":true,"freeBytes":1234567,"message":null})
}

fn job() -> Value {
    json!({"id":"a-45","workId":ID,"title":"作品","sourceUrl":SERVER,"state":"queued","totalFiles":1,
        "completedFiles":0,"totalBytes":10,"downloadedBytes":0,"currentFile":null,"error":null,"destination":null,
        "createdAt":"2026-12-05T17:35:00.000Z","updatedAt":"2026-12-05T17:35:00.000Z"})
}

fn preview() -> Value {
    json!({"workId":ID,"title":"作品","sourceUrl":SERVER,"manifestId":"preview-one",
        "entries":[{"type":"directory","path":"A","size":null},{"type":"file","path":"A/1:测试.wav","size":10}],
        "totalFiles":1,"totalBytes":10,"unknownSizeFiles":0})
}

fn work() -> Value {
    let first = format!("voice-comic-file-{}", "a".repeat(64));
    let second = format!("voice-comic-file:{}", "b".repeat(64));
    json!({"id":format!("voice-comic:{ID}"),"title":"作品","rjCode":ID,"rootPaths":["/private/path"],
        "coverPath":format!("/api/voice-comic/covers/{ID}"),
        "mediaFiles":[
            {"type":"video","id":first,"url":format!("/api/media/{first}"),"relativePath":"original.mp4","durationMs":100_000},
            {"type":"video","id":second,"url":format!("/api/media/{}",second.replace(':',"%3A")),"relativePath":"translated.mp4"}
        ],
        "metadataJson":{"token":TOKEN,"genres":[{"name":"中文"}],"voiceComicDurationsMs":{&second:100_000},
            "voiceComicEditions":{&second:"translated"}}
    })
}

fn png() -> Response {
    let mut data = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(1200, 160)
        .write_to(&mut data, image::ImageFormat::Png)
        .unwrap();
    Response::builder()
        .status(200)
        .header("content-type", "image/png")
        .body(Body::from(data.into_inner()))
        .unwrap()
}

#[test]
fn service_policy_and_encrypted_import() {
    for url in [
        "http://127.0.0.1",
        "http://192.168.0.77:8090",
        "http://100.64.0.7/path",
        "http://[::1]",
        "http://[fc00::1]:8092",
        "http://[fd00::1]",
        "http://[fdff:1234::5]:8443/proxy",
        "https://example.com/prefix",
    ] {
        for kind in [Service::Nas, Service::Comic] {
            assert_eq!(kind.normalize(&format!("{url}///")).unwrap(), url);
        }
    }
    for url in [
        "http://8.8.8.8",
        "http://100.128.1.1",
        "http://example.com",
        "http://172.32.0.1",
        "http://[fbff::1]",
        "http://[fe00::1]",
        "http://[fd::1]",
        "http://[2001:db8::1]",
        "https://user:pw@host.example",
        "https://server/path?token=123",
        "https://host/#",
        "file:///tmp/image",
    ] {
        assert!(Service::Nas.normalize(url).is_err());
        assert!(Service::Comic.normalize(url).is_err());
    }
    for url in [
        "http://localhost",
        "http://nas.local:8080/comic",
        "http://[fe80::1]",
    ] {
        assert!(Service::Nas.normalize(url).is_err());
        assert_eq!(Service::Comic.normalize(url).unwrap(), url);
    }
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let good = json!({"serviceUrl":"http://127.0.0.1:8080/prefix","token":NAS});
    import_nas(&core, &good).unwrap();
    assert!(import_nas(&core, &json!({"serviceUrl":"","token":NAS})).is_err());
    assert!(import_nas(
        &core,
        &json!({"serviceUrl":"https://example.com","token":NAS,"extra":true})
    )
    .is_err());
    assert!(core.setting(Service::Nas.key()).is_null());
    drop(core);
    let data = std::fs::read(dir.path().join("preferences.sqlite")).unwrap();
    assert!(!data.windows(NAS.len()).any(|w| w == NAS.as_bytes()));
    let saved = Service::Nas.read(&open(&dir)).unwrap();
    assert_eq!(saved.current().unwrap().url, good["serviceUrl"]);
}

#[tokio::test]
async fn clearing_nas_forgets_only_the_active_credentials_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let kept = Server::new().await;
    let removed = Server::new().await;
    for server in [&kept, &removed] {
        server.json(status());
        call(
            &core,
            "nasDownload:configure",
            json!({"serviceUrl":server.base,"token":NAS}),
        )
        .await;
    }
    call(&core, "nasDownload:configure", json!({"serviceUrl":""})).await;
    drop(core);

    let core = open(&dir);
    let config = call(&core, "nasDownload:config", Value::Null).await;
    assert_eq!(config["hasToken"], false);
    assert_eq!(config["serviceUrl"], "");
    assert_eq!(config["otherServiceUrls"], json!([kept.base]));
    assert!(core
        .dispatch("nasDownload:configure", json!({"serviceUrl":removed.base}))
        .await
        .is_err());
    assert_eq!(removed.requests().len(), 1);
    kept.json(status());
    call(
        &core,
        "nasDownload:configure",
        json!({"serviceUrl":kept.base}),
    )
    .await;
    assert_eq!(kept.requests()[1]["auth"], format!("Bearer {NAS}"));
}

#[tokio::test]
async fn nas_verifies_before_switching_and_filters_credentials() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let (a, b) = (Server::new().await, Server::new().await);
    let mut reply = status();
    reply["private"] = json!("never disclose");
    reply["message"] = json!(format!(
        "{NAS} Bearer other https://user:pwd@proxy.test/?key=private"
    ));
    a.json(reply);
    let data = call(
        &core,
        "nasDownload:configure",
        json!({"serviceUrl":a.base,"token":NAS}),
    )
    .await;
    assert!(data["status"].get("private").is_none());
    assert_eq!(
        data["status"]["message"],
        "[已隐藏] Bearer [已隐藏] https://proxy.test/"
    );
    assert_eq!(a.requests()[0]["auth"], format!("Bearer {NAS}"));
    assert!(core
        .dispatch("nasDownload:configure", json!({"serviceUrl":b.base}))
        .await
        .is_err());
    assert!(b.requests().is_empty());
    b.failure(401);
    assert!(core
        .dispatch(
            "nasDownload:configure",
            json!({"serviceUrl":b.base,"token":"other"})
        )
        .await
        .unwrap_err()
        .contains("密钥无效"));
    assert_eq!(
        call(&core, "nasDownload:config", Value::Null).await["serviceUrl"],
        a.base
    );
    b.json(status());
    let changed = call(
        &core,
        "nasDownload:configure",
        json!({"serviceUrl":b.base,"token":"other"}),
    )
    .await;
    assert_eq!(changed["otherServiceUrls"], json!([a.base]));
    a.json(status());
    call(&core, "nasDownload:configure", json!({"serviceUrl":a.base})).await;
    assert_eq!(a.requests()[1]["auth"], format!("Bearer {NAS}"));
    a.reply(
        Response::builder()
            .status(307)
            .header("location", b.base.as_str())
            .body(Body::empty())
            .unwrap(),
    );
    assert!(core
        .dispatch("nasDownload:status", Value::Null)
        .await
        .unwrap_err()
        .contains("重定向"));
    assert_eq!(b.requests().len(), 2);
}

#[tokio::test]
async fn nas_job_retry_delay_is_optional_and_validated() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let server = Server::new().await;
    server.import(&core);
    for delay in [json!(45), json!(0), Value::Null] {
        let mut pending = job();
        pending["state"] = json!("failed");
        pending["retryInSeconds"] = delay;
        server.json(json!([pending]));
        assert_eq!(
            call(&core, "nasDownload:jobs", Value::Null).await,
            json!([pending])
        );
    }
    for invalid in [json!(-1), json!("soon"), json!(1.5)] {
        let mut pending = job();
        pending["retryInSeconds"] = invalid;
        server.json(json!([pending]));
        assert!(core
            .dispatch("nasDownload:jobs", Value::Null)
            .await
            .is_err());
    }
}

#[tokio::test]
async fn nas_issued_manifest_and_explicit_actions() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let server = Server::new().await;
    server.import(&core);
    let source = json!({"workId":"rj1234567","sourceUrl":"https://asmr.one/works"});
    let mut select = source.clone();
    select["manifestId"] = json!("preview-one");
    select["selectedPaths"] = json!(["A/1:测试.wav"]);
    assert!(core
        .dispatch("nasDownload:enqueue", select.clone())
        .await
        .is_err());
    assert!(core
        .dispatch(
            "nasDownload:enqueue",
            json!({"workId":ID,"sourceUrl":"https://evil.test"})
        )
        .await
        .is_err());
    assert!(server.requests().is_empty());
    server.json(preview());
    assert_eq!(
        call(&core, "nasDownload:preview", source.clone()).await,
        preview()
    );
    for paths in [
        json!(["A/../a"]),
        json!(["A", "A"]),
        json!(["A/b.wav"]),
        json!([]),
        Value::Null,
    ] {
        let mut invalid = select.clone();
        invalid["selectedPaths"] = paths;
        assert!(core.dispatch("nasDownload:enqueue", invalid).await.is_err());
    }
    assert_eq!(server.requests().len(), 1);
    server.json(job());
    assert_eq!(
        call(&core, "nasDownload:enqueue", select.clone()).await,
        job()
    );
    let hits = server.requests();
    assert_eq!(hits[1]["body"]["selectedPaths"], select["selectedPaths"]);
    assert_eq!(hits[1]["body"]["workId"], ID);
    assert_eq!(hits[1]["body"]["sourceUrl"], SERVER);
    server.json(json!([job()]));
    assert_eq!(
        call(&core, "nasDownload:jobs", Value::Null).await,
        json!([job()])
    );
    for action in ["pause", "retry"] {
        server.json(job());
        call(
            &core,
            &format!("nasDownload:{action}"),
            json!({"jobId":"a-45"}),
        )
        .await;
        assert_eq!(
            server.requests().last().unwrap()["path"],
            format!("/prefix/api/jobs/a-45/{action}")
        );
    }
    server.failure(503);
    assert!(core
        .dispatch("nasDownload:enqueue", source)
        .await
        .unwrap_err()
        .contains("503"));
    assert_eq!(server.requests().len(), 6);
    server.json(status());
    call(
        &core,
        "nasDownload:configure",
        json!({"serviceUrl":server.base}),
    )
    .await;
    assert!(core.dispatch("nasDownload:enqueue", select).await.is_err());
    assert_eq!(server.requests().len(), 7);
}

#[tokio::test]
async fn inventory_preserves_unconfirmed_paths_without_reporting_media() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let download = Server::new().await;
    download.import(&core);
    let lookup = || call(&core, "nasDownload:inventory", json!({"workId":ID}));
    for status in ["placeholder", "link", "unreadable"] {
        download.json(
            json!({"workId":ID,"state":"unknown","indexed":false,"inLibrary":null,
            "mediaStatus":status,"job":null,"destination":ID,"message":"请核对目录后重新检查。"}),
        );
        let result = lookup().await;
        assert_eq!(result["state"], "unknown");
        assert_eq!(result["mediaStatus"], status);
        assert_eq!(result["destination"], ID);
        assert!(result["inLibrary"].is_null());
    }
    download.json(
        json!({"workId":ID,"state":"missing","indexed":false,"inLibrary":false,
        "mediaStatus":"placeholder","job":null,"destination":null,"message":null}),
    );
    assert_eq!(lookup().await["state"], "unknown");
    download.json(
        json!({"workId":ID,"state":"exists","indexed":false,"inLibrary":true,
        "mediaStatus":"present","job":null,"destination":ID,"message":null}),
    );
    let result = lookup().await;
    assert_eq!(result["mediaStatus"], "present");
    assert_eq!(result["state"], "exists");
}

#[tokio::test]
async fn inventory_retries_only_transient_reads_and_merges_evidence() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let (download, library) = (Server::new().await, Server::new().await);
    let query = json!({"workId":"rj1234567"});
    let missing = json!({"workId":ID,"state":"missing","indexed":false,"inLibrary":false,
        "job":null,"destination":null,"message":null});
    let lookup = || call(&core, "nasDownload:inventory", query.clone());
    assert_eq!(lookup().await["state"], "unknown");
    download.import(&core);
    download.failure(503);
    download.json(missing.clone());
    assert_eq!(lookup().await, missing);
    assert_eq!(download.requests().len(), 2);
    assert!(download
        .requests()
        .iter()
        .all(|req| req["path"] == "/prefix/api/inventory" && req["body"]["workId"] == ID));
    download.reply(
        Response::builder()
            .status(503)
            .header("Retry-After", "120")
            .body(Body::empty())
            .unwrap(),
    );
    assert_eq!(lookup().await["state"], "unknown");
    assert_eq!(download.requests().len(), 3);
    crate::library::upsert_remote(&core.db.lock().unwrap(), &library.base, "NAS", false).unwrap();
    download.failure(403);
    library.failure(500);
    library.json(json!({"works":[{"id":1234567}],"pagination":{"totalCount":1,"currentPage":1}}));
    assert_eq!(lookup().await["state"], "exists");
    assert_eq!(library.requests()[0]["path"], "/prefix/api/work/1234567");
    assert!(library.requests().iter().all(|req| req["auth"].is_null()));
    download.json(missing.clone());
    library.json(json!({"id":1234567,"rjCode":"RJ01234568"}));
    assert_eq!(lookup().await["state"], "unknown");
    download.json(missing.clone());
    library.reply("");
    assert_eq!(lookup().await, missing);
}

#[tokio::test]
async fn comic_proxy_covers_range_and_offline_edition_resume() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    core.start_media().await.unwrap();
    let server = Server::new().await;
    let config = server.comic(&core).await;
    let work = server.catalog(&core).await;
    assert_eq!(
        server.requests()[3]["path"],
        "/prefix/api/works?limit=200&cursor=next%26offset%3D2"
    );
    let selected = &work["mediaFiles"][1];
    let id = selected["id"].as_str().unwrap();
    assert!(id.starts_with(&format!(
        "voice-comic:{}:media:",
        config["sourceId"].as_str().unwrap()
    )));
    assert_eq!(work["metadataJson"]["voiceComicEditions"][id], "translated");
    assert_eq!(selected["durationMs"], 100_000);
    for private in [TOKEN, server.base.as_str(), "/private/path"] {
        assert!(!work.to_string().contains(private));
    }
    let cover = work["coverPath"].as_str().unwrap();
    server.reply(png());
    let get = || core.http.get(cover).send();
    let (a, b) = tokio::join!(get(), get());
    let bytes = a.unwrap().bytes().await.unwrap();
    assert_eq!(image::load_from_memory(&bytes).unwrap().width(), 960);
    assert_eq!(b.unwrap().bytes().await.unwrap(), bytes);
    let head = core.http.head(cover).send().await.unwrap();
    assert_eq!(head.headers()["content-length"], bytes.len().to_string());
    assert_eq!(server.requests().len(), 5);
    server.reply(
        Response::builder()
            .status(206)
            .header("Content-Type", "video/mp4")
            .header("Content-Range", "bytes 0-9/10")
            .body(Body::from("0123456789"))
            .unwrap(),
    );
    let stream = core
        .http
        .get(selected["url"].as_str().unwrap())
        .header("Range", "bytes=2-5")
        .send()
        .await
        .unwrap();
    assert_eq!(stream.status(), 206);
    assert_eq!(stream.text().await.unwrap(), "2345");
    assert!(server
        .requests()
        .iter()
        .all(|r| r["auth"] == format!("Bearer {TOKEN}")));
    assert!(server.requests().last().unwrap()["range"].is_string());
    call(
        &core,
        "voiceComic:rememberWork",
        json!({"workId":work["id"],"mediaId":id}),
    )
    .await;
    for (path, position) in [
        (&selected["path"], 35000),
        (&work["mediaFiles"][0]["path"], 80000),
    ] {
        call(
            &core,
            "playback:saveState",
            json!({"filePath":path,"positionMs":position,"durationMs":100000}),
        )
        .await;
    }
    let text: String = core
        .db
        .lock()
        .unwrap()
        .query_row("SELECT snapshot_json FROM voice_comic_history", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert!(!text.contains("http://") && !text.contains(TOKEN));
    drop(core);
    let core = open(&dir);
    core.start_media().await.unwrap();
    core.db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO voice_comic_history(source_id,work_id,snapshot_json,last_media_id,last_played_at)
             VALUES (?,'broken','{broken','invalid','2026-12-01')",
            [config["sourceId"].as_str().unwrap()],
        )
        .unwrap();
    let recent = call(&core, "voiceComic:recentWorks", Value::Null).await;
    assert_eq!(recent.as_array().unwrap().len(), 1);
    assert_eq!(recent[0]["metadataJson"]["voiceComicLastPlayedMediaId"], id);
    assert_eq!(recent[0]["metadataJson"]["voiceComicLastPositionMs"], 35000);
    assert_eq!(recent[0]["progress"], 0.35);
    // After restart the catalog is empty. An offline edition change must use the saved snapshot.
    let original = &recent[0]["mediaFiles"][0]["id"];
    call(
        &core,
        "voiceComic:rememberWork",
        json!({"workId":recent[0]["id"],"mediaId":original}),
    )
    .await;
    let switched = call(&core, "voiceComic:recentWorks", Value::Null).await;
    assert_eq!(
        &switched[0]["metadataJson"]["voiceComicLastPlayedMediaId"],
        original
    );
    assert_eq!(switched[0]["progress"], 0.8);
    let new_cover = recent[0]["coverPath"].as_str().unwrap();
    assert_ne!(new_cover, cover);
    assert_eq!(
        core.http
            .get(new_cover)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap(),
        bytes
    );
    assert_eq!(server.requests().len(), 6);
}

#[tokio::test]
async fn comic_switch_rejects_stale_capabilities_and_foreign_endpoints() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    core.start_media().await.unwrap();
    let (a, b) = (Server::new().await, Server::new().await);
    let old = a.comic(&core).await;
    let old_scope = comic::session(&core).unwrap().scope();
    assert!(check_scope(&core, &old_scope));
    assert!(media_token(&core, &old_scope, &format!("{}/api/status", a.base)).is_err());
    assert!(media_token(
        &core,
        &old_scope,
        &format!("{}/api/voice-comic/covers/{ID}", b.base)
    )
    .is_err());
    let work = a.catalog(&core).await;
    let input = json!({"workId":work["id"],"mediaId":work["mediaFiles"][0]["id"]});
    call(&core, "voiceComic:rememberWork", input.clone()).await;
    let save = |item: &Value, position: u64| {
        call(
            &core,
            "playback:saveState",
            json!({
                "filePath":item["mediaFiles"][0]["path"],"positionMs":position,"durationMs":100000
            }),
        )
    };
    save(&work, 12000).await;
    let payload = json!({"serviceUrl":b.base});
    assert!(call(&core, "voiceComic:setup", payload).await["error"].is_string());
    assert!(b.requests().is_empty());
    b.json(json!({"libraryKind":"kikoeru"}));
    let failed = call(
        &core,
        "voiceComic:setup",
        json!({"serviceUrl":b.base,"token":TOKEN}),
    )
    .await;
    assert!(failed["error"].as_str().unwrap().contains("不是音声漫画"));
    assert_eq!(call(&core, "voiceComic:getConfig", Value::Null).await, old);
    let new = b.comic(&core).await;
    assert_ne!(new["sourceId"], old["sourceId"]);
    assert!(!check_scope(&core, &old_scope));
    for url in [&work["coverPath"], &work["mediaFiles"][0]["url"]] {
        assert_eq!(
            core.http
                .get(url.as_str().unwrap())
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
    }
    assert_eq!(a.requests().len(), 4);
    assert!(core
        .dispatch("voiceComic:rememberWork", input)
        .await
        .is_err());
    assert_eq!(
        call(&core, "voiceComic:recentWorks", Value::Null).await,
        json!([])
    );
    let other = b.catalog(&core).await;
    assert_eq!(other["rjCode"], work["rjCode"]);
    assert_ne!(
        other["mediaFiles"][0]["path"],
        work["mediaFiles"][0]["path"]
    );
    call(
        &core,
        "voiceComic:rememberWork",
        json!({"workId":other["id"],"mediaId":other["mediaFiles"][0]["id"]}),
    )
    .await;
    save(&other, 63000).await;
    let second = call(&core, "voiceComic:recentWorks", Value::Null).await;
    assert_eq!(second[0]["progress"], 0.63);
    a.json(json!({"libraryKind":SUMMARY}));
    call(&core, "voiceComic:setup", json!({"serviceUrl":a.base})).await;
    assert_eq!(call(&core, "voiceComic:getConfig", Value::Null).await, old);
    let restored = call(&core, "voiceComic:recentWorks", Value::Null).await;
    assert_eq!(restored.as_array().unwrap().len(), 1);
    assert_eq!(restored[0]["id"], work["id"]);
    assert_eq!(restored[0]["progress"], 0.12);
    assert!(check_scope(&core, &old_scope));
    core.set_setting("voiceComic.enabled", &json!(false))
        .unwrap();
    assert!(!check_scope(&core, &old_scope));
    assert_eq!(
        core.http
            .get(work["coverPath"].as_str().unwrap())
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert!(core
        .dispatch("voiceComic:listWorks", Value::Null)
        .await
        .is_err());
}

#[tokio::test]
async fn comic_rejects_invalid_assets_and_scrubs_scan() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let server = Server::new().await;
    server.comic(&core).await;
    let mut corrupt = work();
    corrupt["mediaFiles"][0]["url"] = json!("https://other.example.com/file?token=private");
    server.json(json!({"libraryKind":SUMMARY}));
    server.json(json!({"items":[corrupt]}));
    assert!(core
        .dispatch("voiceComic:listWorks", Value::Null)
        .await
        .is_err());
    server.failure(403);
    assert_eq!(
        call(&core, "voiceComic:getScanStatus", Value::Null).await,
        Value::Null
    );
    let scan = json!({"running":true,"lastStartedAt":"2026-12-05T17:35:00Z","lastCompletedAt":null,"lastError":TOKEN});
    server.json(json!({"accepted":true,"status":scan}));
    let result = call(&core, "voiceComic:startScan", Value::Null).await;
    assert_eq!(
        result["status"]["lastStartedAt"],
        "2026-12-05T17:35:00.000Z"
    );
    assert!(!result.to_string().contains(TOKEN));
    assert_eq!(server.requests().last().unwrap()["method"], "POST");
    assert!(server.requests().last().unwrap()["confirmEmpty"].is_null());
    let receipt = json!({"id":"abcd".repeat(8),"workCount":52});
    server.json(
        json!({"running":false,"lastStartedAt":null,"lastCompletedAt":null,
        "lastError":TOKEN,"emptyScan":receipt}),
    );
    let blocked = call(&core, "voiceComic:getScanStatus", Value::Null).await;
    assert_eq!(blocked["emptyScan"], receipt);
    assert!(!blocked.to_string().contains(TOKEN));
    server.json(json!({"accepted":true,"status":scan}));
    call(
        &core,
        "voiceComic:startScan",
        json!({"confirmEmpty":receipt["id"]}),
    )
    .await;
    assert_eq!(
        server.requests().last().unwrap()["confirmEmpty"],
        receipt["id"]
    );
    assert!(core
        .dispatch("voiceComic:startScan", json!({"confirmEmpty":true}))
        .await
        .is_err());
}

#[tokio::test]
async fn comic_same_size_replacement_updates_routes_and_history_without_losing_position() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    core.start_media().await.unwrap();
    let server = Server::new().await;
    server.comic(&core).await;
    let mut raw = work();
    raw["mediaFiles"][0]["sizeBytes"] = json!(10);
    raw["mediaFiles"][0]["mediaVersion"] = json!("b".repeat(24));
    raw["coverPath"] = json!(format!("/api/assets/voice-comic-file-{}", "c".repeat(64)));
    raw["coverVersion"] = json!("c".repeat(24));
    let list = |raw: &Value| {
        server.json(json!({"libraryKind":SUMMARY}));
        server.json(json!({"items":[raw],"nextCursor":null}));
        call(&core, "voiceComic:listWorks", Value::Null)
    };
    let first = list(&raw).await;
    let original = &first[0]["mediaFiles"][0];
    call(
        &core,
        "voiceComic:rememberWork",
        json!({"workId":first[0]["id"],"mediaId":original["id"]}),
    )
    .await;
    call(
        &core,
        "playback:saveState",
        json!({"filePath":original["path"],"positionMs":19000,"durationMs":100000}),
    )
    .await;
    raw["mediaFiles"][0]["mediaVersion"] = json!("d".repeat(24));
    let next = list(&raw).await;
    let replaced = &next[0]["mediaFiles"][0];
    assert_eq!(original["id"], replaced["id"]);
    assert_eq!(original["path"], replaced["path"]);
    assert_ne!(original["url"], replaced["url"]);
    assert_eq!(first[0]["mediaFiles"][1], next[0]["mediaFiles"][1]);
    assert_eq!(first[0]["coverPath"], next[0]["coverPath"]);
    let recent = call(&core, "voiceComic:recentWorks", Value::Null).await;
    assert_eq!(recent[0]["mediaFiles"][0], *replaced);
    assert_eq!(recent[0]["metadataJson"]["voiceComicLastPositionMs"], 19000);
    assert!(comic::resource(&format!(
        "/api/media/voice-comic-file-{}?v={}&token=x",
        "a".repeat(64),
        "b".repeat(24)
    ))
    .is_err());
}

#[tokio::test]
async fn comic_tags_match_product_and_genre_ids_and_keep_expired_labels_offline() {
    let dir = tempfile::tempdir().unwrap();
    // Make a refresh fail locally even on a machine with a working connection.
    let open_offline = || {
        let mut core = open(&dir);
        Arc::get_mut(&mut core).unwrap().http = reqwest::Client::builder()
            .no_proxy()
            .resolve_to_addrs("www.dlsite.com", &[])
            .build()
            .unwrap();
        core
    };
    let core = open_offline();
    core.set_setting("voiceComic.enabled", &json!(true))
        .unwrap();
    assert_eq!(
        call(&core, "voiceComic:dlsiteTags", json!("RJ123456?next=1")).await,
        json!([])
    );
    let tags = json!([{"product_id":ID,"workno":ID,"genres":[
        {"id":2,"name":"奇幻冒险","name_base":"冒険"},
        {"id":1,"name":"幻想","name_base":"ファンタジー"}],
        "genres_replaced":[{"id":1,"name":"奇幻"}]}]);
    let expected =
        json!([{"original":"冒険","label":"奇幻冒险"},{"original":"ファンタジー","label":"奇幻"}]);
    assert_eq!(super::tags::parse(&tags, ID), Some(expected.clone()));
    assert!(super::tags::parse(&tags, "RJ123456").is_none());
    core.db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO voice_comic_dlsite_tags VALUES(?,?,?)",
            rusqlite::params![
                ID,
                expected.to_string(),
                chrono::Utc::now().timestamp_millis()
            ],
        )
        .unwrap();
    assert_eq!(
        call(&core, "voiceComic:dlsiteTags", json!(ID)).await,
        expected
    );
    core.db
        .lock()
        .unwrap()
        .execute("UPDATE voice_comic_dlsite_tags SET fetched_at=0", [])
        .unwrap();
    drop(core);
    let core = open_offline();
    assert_eq!(
        call(&core, "voiceComic:dlsiteTags", json!(ID)).await,
        expected
    );
    core.db
        .lock()
        .unwrap()
        .execute("UPDATE voice_comic_dlsite_tags SET tags_json='{broken'", [])
        .unwrap();
    assert_eq!(
        call(&core, "voiceComic:dlsiteTags", json!(ID)).await,
        json!([])
    );
}

fn comic_work(code: &str, seed: char) -> Value {
    let id = format!("voice-comic-file-{}", seed.to_string().repeat(64));
    let image = format!("voice-comic-file:{}", seed.to_string().repeat(64));
    json!({
        "id":format!("voice-comic:{code}"),"title":"新作","rjCode":code,
        "coverPath":format!("/api/voice-comic/covers/{code}"),
        "mediaFiles":[
            {"type":"video","id":id,"url":format!("/api/media/{id}"),"relativePath":"movie.mp4","durationMs":80_000},
            {"type":"image","id":image,"url":format!("/api/media/{}",image.replace(':',"%3A")),"relativePath":"folder.jpg"}
        ],
        "metadataJson":{"tags":["幻想",TOKEN],"genres":[{"name":"中文"}],"work_name":"作品二","circle":"社团",
            "created_at":"2026-11-28","updated_at":"2026-12-09","voiceComicEditions":{&id:"translated"}}
    })
}

#[tokio::test]
async fn comic_pages_and_lightweight_search_share_the_catalog_but_not_the_cursor() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    core.start_media().await.unwrap();
    let server = Server::new().await;
    let config = server.comic(&core).await;
    let source = &config["sourceId"];
    let list = |params| call(&core, "voiceComic:listWorks", params);
    let second = comic_work("RJ01234568", 'c');
    let cursor = "page 2/+&offset=2";
    server.json(json!({"libraryKind":SUMMARY,"workCount":2}));
    server.json(json!({"items":[work()],"nextCursor":cursor}));
    let first = list(json!({"sourceId":source,"mode":"page","limit":12,"cursor":null})).await;
    let first_work = &first["items"][0];
    assert_eq!(first["nextCursor"], cursor);
    assert_eq!(first["totalCount"], 2);
    assert_eq!(first["items"].as_array().unwrap().len(), 1);
    assert_eq!(server.requests().len(), 3);
    assert_eq!(server.requests()[1]["path"], "/prefix/api/library/summary");
    assert_eq!(server.requests()[2]["path"], "/prefix/api/works?limit=12");

    server.json(json!({"libraryKind":SUMMARY}));
    server.json(json!({"items":[work()],"nextCursor":"index/2"}));
    server.json(json!({"items":[second],"nextCursor":null}));
    let index = list(json!({"sourceId":source,"mode":"index"})).await;
    assert_eq!(server.requests()[4]["path"], "/prefix/api/works?limit=200");
    assert_eq!(
        server.requests()[5]["path"],
        "/prefix/api/works?limit=200&cursor=index%2F2"
    );
    assert_eq!(index.as_array().unwrap().len(), 2);
    assert_eq!(index[0]["id"], first_work["id"]);
    assert_eq!(index[1]["coverPath"], Value::Null);
    assert_eq!(index[1]["subtitleFiles"], json!([]));
    let version = index[1]["mediaFiles"][0]["id"].as_str().unwrap();
    assert_eq!(
        index[1]["mediaFiles"],
        json!([{"type":"video","id":version}])
    );
    let metadata = &index[1]["metadataJson"];
    assert_eq!(metadata["voiceComicEditions"][version], "translated");
    assert_eq!(metadata["tags"], json!(["幻想"]));
    assert_eq!(metadata["genres"], json!(["中文"]));
    for key in ["created_at", "updated_at", "circle", "work_name"] {
        assert_eq!(metadata[key], second["metadataJson"][key]);
    }
    for private in [TOKEN, "http://", "relativePath", "/api/", ".mp4", ".jpg"] {
        assert!(!index.to_string().contains(private));
    }
    let selection = json!({"sourceId":source,"mode":"selection","ids":[index[1]["id"],"missing",index[0]["id"]]});
    let selected = list(selection.clone()).await;
    assert_eq!(selected.as_array().unwrap().len(), 2);
    assert_eq!(selected[0]["id"], index[1]["id"]);
    assert_eq!(selected[1], *first_work);
    assert!(selected[0]["coverPath"]
        .as_str()
        .unwrap()
        .starts_with("http://127.0.0.1:"));
    assert_eq!(selected[0]["mediaFiles"][0]["relativePath"], "movie.mp4");
    assert_eq!(selected[0]["mediaFiles"][1]["type"], "image");
    for invalid in [&selected[0]["mediaFiles"][1], &first_work["mediaFiles"][0]] {
        assert!(core
            .dispatch(
                "voiceComic:rememberWork",
                json!({"workId":selected[0]["id"],"mediaId":invalid["id"]}),
            )
            .await
            .is_err());
    }
    assert_eq!(
        call(&core, "voiceComic:recentWorks", Value::Null).await,
        json!([])
    );
    assert!(selected[0]["mediaFiles"][0]["url"]
        .as_str()
        .unwrap()
        .starts_with("http://127.0.0.1:"));
    assert_eq!(server.requests().len(), 6);
    assert!(index.to_string().len() < selected.to_string().len());

    server.json(json!({"items":[second],"nextCursor":null}));
    let next = list(json!({"sourceId":source,"mode":"page","limit":40,"cursor":cursor})).await;
    assert_eq!(next["items"][0], selected[0]);
    assert!(next["nextCursor"].is_null());
    assert_eq!(next["totalCount"], 2);
    assert_eq!(
        server.requests()[6]["path"],
        "/prefix/api/works?limit=40&cursor=page+2%2F%2B%26offset%3D2"
    );
    let media = &first_work["mediaFiles"][1];
    call(
        &core,
        "voiceComic:rememberWork",
        json!({"workId":first_work["id"],"mediaId":media["id"]}),
    )
    .await;
    call(
        &core,
        "playback:saveState",
        json!({"filePath":media["path"],"positionMs":27000,"durationMs":100000}),
    )
    .await;
    let with_history = list(selection).await;
    assert_eq!(with_history[1]["progress"], 0.27);
    assert_eq!(
        with_history[1]["metadataJson"]["voiceComicLastPlayedMediaId"],
        media["id"]
    );
    assert_eq!(server.requests().len(), 7);
    assert!(server
        .requests()
        .iter()
        .all(|hit| hit["auth"] == format!("Bearer {TOKEN}")
            && !hit["path"].as_str().unwrap().contains(TOKEN)));
}

#[tokio::test]
async fn comic_bad_page_or_index_preserves_previous_cursor_and_works_for_retry() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let server = Server::new().await;
    let config = server.comic(&core).await;
    let source = &config["sourceId"];
    let page = |cursor| json!({"sourceId":source,"mode":"page","limit":20,"cursor":cursor});
    let list = |params| core.dispatch("voiceComic:listWorks", params);
    let second = comic_work("RJ01234568", 'c');
    let third = comic_work("RJ01234569", 'd');
    server.json(json!({"libraryKind":SUMMARY}));
    server.json(json!({"items":[work()],"nextCursor":"a"}));
    let first = list(page(Value::Null)).await.unwrap();
    assert!(first["totalCount"].is_null());
    server.json(json!({"items":[second],"nextCursor":"b"}));
    let second_page = list(page(json!("a"))).await.unwrap();

    let mut corrupt = third.clone();
    corrupt["mediaFiles"][0]["url"] = json!(format!("https://bad.example/{TOKEN}"));
    for invalid in [
        json!({"items":[third],"nextCursor":"a"}),
        json!({"items":[third],"nextCursor":"b"}),
        json!({"items":[third],"nextCursor":TOKEN}),
        json!({"items":[],"nextCursor":"c"}),
        json!({"items":[work()],"nextCursor":null}),
        json!({"items":[third,third],"nextCursor":null}),
        json!({"items":[corrupt],"nextCursor":null}),
        json!({"items":vec![third.clone();21],"nextCursor":null}),
    ] {
        server.json(invalid);
        let err = list(page(json!("b"))).await.unwrap_err();
        assert!(!err.contains(TOKEN));
    }
    server.failure(503);
    assert!(list(page(Value::Null)).await.is_err());
    server.json(json!({"libraryKind":SUMMARY}));
    server.json(json!({"items":[third],"nextCursor":"index"}));
    server.json(json!({"items":[second],"nextCursor":"index"}));
    assert!(list(json!({"sourceId":source,"mode":"index"}))
        .await
        .is_err());
    let id = format!(
        "voice-comic:{}:work:{}",
        source.as_str().unwrap(),
        third["id"].as_str().unwrap()
    );
    let old = list(json!({"sourceId":source,"mode":"selection","ids":[first["items"][0]["id"],id,second_page["items"][0]["id"]]})).await.unwrap();
    assert_eq!(old, json!([first["items"][0], second_page["items"][0]]));
    server.json(json!({"items":[third],"nextCursor":null}));
    let retry = list(page(json!("b"))).await.unwrap();
    assert_eq!(retry["items"][0]["id"], id);
}

#[tokio::test]
async fn comic_page_payloads_and_selection_are_bound_to_the_current_source() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let (a, b) = (Server::new().await, Server::new().await);
    let old = a.comic(&core).await;
    let source = &old["sourceId"];
    let list = |params| core.dispatch("voiceComic:listWorks", params);
    for invalid in [
        json!({"mode":"page","limit":12,"cursor":null}),
        json!({"sourceId":source,"mode":"page","limit":30,"cursor":null}),
        json!({"sourceId":source,"mode":"page","limit":200,"cursor":null}),
        json!({"sourceId":source,"mode":"page","limit":60,"cursor":"foreign"}),
        json!({"sourceId":source,"mode":"page","limit":20}),
        json!({"sourceId":source,"mode":"selection","ids":[1]}),
        json!({"sourceId":source,"mode":"selection","ids":(0..61).map(|i| i.to_string()).collect::<Vec<_>>()}),
        json!({"sourceId":source,"mode":"index","url":"https://bad.example/"}),
        json!({"sourceId":source,"mode":"other"}),
    ] {
        assert!(list(invalid.clone()).await.is_err(), "{invalid}");
    }
    assert_eq!(a.requests().len(), 1);
    a.json(json!({"libraryKind":SUMMARY}));
    a.json(json!({"items":[work()],"nextCursor":"next"}));
    let page = list(json!({"sourceId":source,"mode":"page","limit":40,"cursor":null}))
        .await
        .unwrap();
    let new = b.comic(&core).await;
    let ids = json!([page["items"][0]["id"]]);
    assert!(list(json!({"sourceId":source,"mode":"index"}))
        .await
        .is_err());
    assert!(
        list(json!({"sourceId":source,"mode":"selection","ids":ids}))
            .await
            .is_err()
    );
    assert!(
        list(json!({"sourceId":new["sourceId"],"mode":"page","limit":60,"cursor":"next"}))
            .await
            .is_err()
    );
    assert_eq!(
        list(json!({"sourceId":new["sourceId"],"mode":"selection","ids":ids}))
            .await
            .unwrap(),
        json!([])
    );
    assert_eq!(a.requests().len(), 3);
    assert_eq!(b.requests().len(), 1);
    b.json(json!({"libraryKind":SUMMARY}));
    b.json(json!({"items":[work()],"nextCursor":null}));
    let legacy = list(json!({})).await.unwrap();
    assert_eq!(
        legacy[0]["metadataJson"]["voiceComicSourceId"],
        new["sourceId"]
    );
    assert_ne!(legacy[0]["id"], ids[0]);
}

#[tokio::test]
async fn comic_history_merges_only_the_requested_page_and_recovers_a_removed_edition() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let server = Server::new().await;
    let source = server.comic(&core).await["sourceId"]
        .as_str()
        .unwrap()
        .to_owned();
    let selected = server.catalog(&core).await;
    call(
        &core,
        "voiceComic:rememberWork",
        json!({
            "workId":selected["id"],"mediaId":selected["mediaFiles"][1]["id"]
        }),
    )
    .await;
    for (index, position) in [(1, 19_000), (0, 42_000)] {
        call(
            &core,
            "playback:saveState",
            json!({"filePath":selected["mediaFiles"][index]["path"],
            "positionMs":position,"durationMs":100_000}),
        )
        .await;
    }
    // A corrupt history row outside the selection must never be decoded.
    core.db
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO voice_comic_history VALUES(?1,'unrelated','{}',X'FF','invalid')",
            [&source],
        )
        .unwrap();
    let results = call(
        &core,
        "voiceComic:listWorks",
        json!({
            "sourceId":source,"mode":"selection","ids":[selected["id"]]
        }),
    )
    .await;
    assert_eq!(results[0]["progress"], 0.19);

    let mut updated = work();
    updated["mediaFiles"].as_array_mut().unwrap().pop();
    server.json(json!({"libraryKind":SUMMARY}));
    server.json(json!({"items":[comic_work("RJ01234568",'e'), updated],"nextCursor":null}));
    let page = call(
        &core,
        "voiceComic:listWorks",
        json!({
            "sourceId":source,"mode":"page","limit":60,"cursor":null
        }),
    )
    .await;
    assert_eq!(page["items"][0]["progress"], 0);
    assert_eq!(page["items"][1]["progress"], 0.42);
    assert_eq!(
        page["items"][1]["metadataJson"]["voiceComicLastPlayedMediaId"],
        selected["mediaFiles"][0]["id"]
    );
}

#[tokio::test]
async fn comic_first_setup_verifies_before_enabling_and_cannot_replace_a_disabled_profile() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let server = Server::new().await;
    let check = || {
        call(
            &core,
            "voiceComic:getConnection",
            json!({"firstSetup":true}),
        )
    };
    assert_eq!(check().await["needsSetup"], true);
    let input = json!({"serviceUrl":server.base,"token":TOKEN});
    assert!(call(&core, "voiceComic:setup", input.clone()).await["error"].is_string());
    assert!(server.requests().is_empty());
    let mut first = input;
    first["firstSetup"] = json!(true);
    server.failure(401);
    assert!(call(&core, "voiceComic:setup", first.clone()).await["error"].is_string());
    assert_eq!(check().await["needsSetup"], true);
    server.json(json!({"libraryKind":"voice-comic"}));
    let result = call(&core, "voiceComic:setup", first.clone()).await;
    assert_eq!(result["connection"]["configured"], true);
    assert_eq!(
        check().await,
        json!({"configured":true,"needsSetup":false,"serviceUrl":""})
    );
    for channel in [
        "voiceComic:getConnection",
        "voiceComic:recentWorks",
        "voiceComic:startScan",
        "voiceComic:listWorks",
    ] {
        assert!(core.dispatch(channel, Value::Null).await.is_err());
    }
    assert!(call(&core, "voiceComic:setup", first).await["error"].is_string());
    assert_eq!(server.requests().len(), 2);
    core.set_setting("voiceComic.enabled", &json!(true))
        .unwrap();
    assert_eq!(
        call(&core, "voiceComic:getConnection", Value::Null).await["serviceUrl"],
        server.base
    );
}

#[tokio::test]
async fn comic_routes_keep_handles_and_resume_an_interrupted_range_without_replaying_scan() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    core.start_media().await.unwrap();
    let (lan, wan) = (Server::new().await, Server::new().await);
    let config = lan.comic(&core).await;
    let spec = json!({"service":"comic","primary":lan.base});
    let bind = |token: &str| {
        core.dispatch("routes:save", json!({
        "service":"comic","primary":lan.base,"alternate":wan.base,"mode":"auto","token":token
    }))
    };
    assert!(bind("other").await.is_err());
    assert!(wan.requests().is_empty());
    wan.json(json!({"libraryKind":SUMMARY}));
    let info = bind(TOKEN).await.unwrap();
    assert_eq!(info["alternate"], wan.base);
    assert!(!info.to_string().contains(TOKEN));
    assert_eq!(
        call(&core, "voiceComic:getConfig", Value::Null).await,
        config
    );
    lan.json(json!({"ok":true}));
    let item = lan.catalog(&core).await;
    assert_eq!(lan.requests()[1]["path"], "/prefix/health");
    assert!(lan.requests()[1]["auth"].is_null());
    assert_eq!(
        call(&core, "routes:get", spec.clone()).await["active"],
        lan.base
    );

    let broken = async_stream::stream! {
        yield Ok::<_,std::io::Error>(Bytes::from_static(b"abc"));
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        yield Err(std::io::Error::other("LAN disconnected"));
    };
    lan.reply(
        Response::builder()
            .status(206)
            .header("content-type", "video/mp4")
            .header("content-range", "bytes 0-7/8")
            .header("content-length", "8")
            .header("etag", "v1")
            .body(Body::from_stream(broken))
            .unwrap(),
    );
    wan.reply(
        Response::builder()
            .status(206)
            .header("content-type", "video/mp4")
            .header("content-range", "bytes 3-7/8")
            .header("etag", "v1")
            .body(Body::from("defgh"))
            .unwrap(),
    );
    let url = item["mediaFiles"][0]["url"].as_str().unwrap();
    let reply = core
        .http
        .get(url)
        .header("range", "bytes=1-7")
        .send()
        .await
        .unwrap();
    assert_eq!(reply.status(), 206);
    assert_eq!(reply.bytes().await.unwrap(), "bcdefgh");
    assert_eq!(wan.requests()[1]["range"], "bytes=3-7");
    assert_eq!(wan.requests()[1]["auth"], format!("Bearer {TOKEN}"));
    assert_eq!(
        call(&core, "routes:get", spec.clone()).await["active"],
        wan.base
    );

    wan.reply(png());
    let cover = core
        .http
        .get(item["coverPath"].as_str().unwrap())
        .send()
        .await
        .unwrap();
    assert_eq!(cover.status(), 200);
    assert_eq!(wan.requests().len(), 3);
    assert_eq!(lan.requests().len(), 6);
    core.network_changed();
    lan.json(json!({"ok":true}));
    lan.json(json!({"libraryKind":SUMMARY}));
    assert_eq!(
        call(&core, "routes:check", spec.clone()).await["active"],
        lan.base
    );
    lan.failure(502);
    assert!(core
        .dispatch("voiceComic:startScan", Value::Null)
        .await
        .is_err());
    assert_eq!(lan.requests().last().unwrap()["method"], "POST");
    assert_eq!(wan.requests().len(), 3);
    assert_eq!(
        call(&core, "voiceComic:getConfig", Value::Null).await,
        config
    );

    // Saving route preferences must not invalidate an existing gallery handle.
    let manual = call(
        &core,
        "routes:save",
        json!({
            "service":"comic","primary":lan.base,"alternate":wan.base,"mode":"primary"
        }),
    )
    .await;
    assert_eq!(manual["mode"], "primary");
    lan.failure(503);
    assert!(core
        .dispatch("voiceComic:listWorks", Value::Null)
        .await
        .is_err());
    assert_eq!(wan.requests().len(), 3);
    assert_eq!(
        core.http
            .get(url)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap(),
        "abcdefgh"
    );
    drop(core);
    assert_eq!(
        call(&open(&dir), "routes:get", spec).await["mode"],
        "primary"
    );
}

#[tokio::test]
async fn old_comic_connections_infer_only_an_unambiguous_pair_and_share_one_lan_probe() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let lan = Server::new().await;
    lan.comic(&core).await;
    let mut saved = Service::Comic.read(&core).unwrap();
    let remote = "https://comic.invalid/cloud";
    saved
        .select(Service::Comic, &json!({"serviceUrl":remote, "token":TOKEN}))
        .unwrap();
    saved.save(Service::Comic, &core).unwrap();
    let spec = json!({"service":"comic","primary":remote});
    let initial = call(&core, "routes:get", spec.clone()).await;
    assert_eq!(initial["alternate"], lan.base);
    assert_eq!(initial["mode"], "auto");
    lan.json(json!({"ok":true}));
    for _ in 0..8 {
        lan.failure(403);
    }
    let results = futures_util::future::join_all(
        (0..8).map(|_| core.dispatch("voiceComic:getScanStatus", Value::Null)),
    )
    .await;
    assert!(results.into_iter().all(|r| r.unwrap().is_null()));
    let calls = lan.requests();
    let probes: Vec<_> = calls
        .iter()
        .filter(|r| r["path"] == "/prefix/health")
        .collect();
    assert_eq!(probes.len(), 1);
    assert!(probes[0]["auth"].is_null());
    assert_eq!(
        calls
            .iter()
            .filter(|r| r["path"] == "/prefix/api/admin/scan/status")
            .count(),
        8
    );
    let other = "http://192.168.0.123:9010";
    saved
        .select(Service::Comic, &json!({"serviceUrl":other, "token":TOKEN}))
        .unwrap();
    saved.active = Some(remote.into());
    saved.save(Service::Comic, &core).unwrap();
    assert_eq!(
        call(&core, "routes:get", spec.clone()).await["alternate"],
        ""
    );
    saved.entries.get_mut(other).unwrap().token = "Z".repeat(48);
    saved.save(Service::Comic, &core).unwrap();
    assert_eq!(
        call(&core, "routes:get", spec).await["choices"],
        json!([lan.base])
    );
}

#[tokio::test]
async fn nas_routes_fail_over_reads_but_never_resubmit_a_job_or_change_the_active_profile() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let (lan, wan) = (Server::new().await, Server::new().await);
    lan.import(&core);
    wan.json(status());
    call(
        &core,
        "routes:save",
        json!({"service":"nas","primary":lan.base,
        "alternate":wan.base,"token":NAS,"mode":"auto"}),
    )
    .await;
    lan.json(json!({"ok":true}));
    lan.failure(503);
    wan.json(json!([job()]));
    assert_eq!(
        call(&core, "nasDownload:jobs", Value::Null).await[0]["id"],
        "a-45"
    );
    wan.failure(502);
    assert!(core
        .dispatch(
            "nasDownload:enqueue",
            json!({"workId":ID,"sourceUrl":SERVER})
        )
        .await
        .is_err());
    assert_eq!(lan.requests().len(), 2);
    assert_eq!(wan.requests().len(), 3);
    assert_eq!(wan.requests()[2]["method"], "POST");
    assert_eq!(
        call(&core, "nasDownload:config", Value::Null).await["serviceUrl"],
        lan.base
    );
}
