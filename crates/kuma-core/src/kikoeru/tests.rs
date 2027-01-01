use super::*;
use axum::{
    body::Bytes,
    http::{header, HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    Json, Router,
};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tempfile::tempdir;

#[derive(Debug, Clone)]
pub(super) struct Call {
    pub method: Method,
    pub path: String,
    pub token: String,
    pub body: Value,
    pub range: String,
    pub if_none_match: String,
}

pub(super) struct Site {
    pub base: String,
    calls: Arc<Mutex<Vec<Call>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Site {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Site {
    pub fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }

    pub async fn new(f: impl Fn(&Call) -> Response + Send + Sync + 'static) -> Self {
        Self::new_async(move |call| std::future::ready(f(&call))).await
    }

    async fn new_async<F>(f: impl Fn(Call) -> F + Send + Sync + 'static) -> Self
    where
        F: std::future::Future<Output = Response> + Send + 'static,
    {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let log = calls.clone();
        let f = Arc::new(f);
        let router = Router::new().fallback(
            move |method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
                let log = log.clone();
                let f = f.clone();
                async move {
                    let read = |name| {
                        headers
                            .get(name)
                            .and_then(|h| h.to_str().ok())
                            .unwrap_or_default()
                            .to_string()
                    };
                    let call = Call {
                        method,
                        path: uri.path_and_query().unwrap().as_str().to_owned(),
                        token: read(header::AUTHORIZATION),
                        range: read(header::RANGE),
                        if_none_match: read(header::IF_NONE_MATCH),
                        body: serde_json::from_slice(&body).unwrap_or_default(),
                    };
                    log.lock().unwrap().push(call.clone());
                    f(call).await
                }
            },
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self { base, calls, task }
    }
}

#[test]
fn self_hosted_http_requires_a_private_ip_even_for_stored_resources() {
    for base in [
        "http://127.0.0.1",
        "http://[::1]",
        "http://[fc00::1]:8888/kikoeru",
        "http://[fdff:1234::5]:41695",
        "http://10.0.0.2:8888",
        "http://172.16.0.1",
        "http://192.168.0.1/kikoeru",
        "http://100.64.0.1",
        "http://100.127.255.255",
        "https://library.example.org/kikoeru",
    ] {
        assert_eq!(normalize(base).unwrap(), base);
        assert!(api_resource(base, &format!("{base}/api/works")));
        assert!(is_allowed_resource(base, &format!("{base}/media")));
    }
    for base in [
        "http://library.example.org",
        "http://nas.local:8888",
        "http://192.0.2.1",
        "http://[2001:db8::1]",
        "http://[fbff::1]",
        "http://[fe00::1]",
        "http://[fe80::1]",
        "http://[fd::1]",
        "http://100.63.255.255",
        "http://100.128.0.0",
        "http://172.32.0.1",
    ] {
        assert!(normalize(base).unwrap_err().contains("HTTPS"));
        assert!(!api_resource(base, &format!("{base}/api/auth/me")));
        assert!(!is_allowed_resource(base, &format!("{base}/media")));
    }
    assert!(normalize("library.example.org:8888/works").is_err());
    assert_eq!(
        normalize("192.168.0.1:8888/works").unwrap(),
        "http://192.168.0.1:8888"
    );
}

#[test]
fn provider_and_resource_policy() {
    assert_eq!(
        normalize("[::1]:8888/kikoeru/works/").unwrap(),
        "http://[::1]:8888/kikoeru"
    );
    assert_eq!(normalize("http://www.asmr.one/works/").unwrap(), MIRRORS[2]);
    assert_eq!(normalize("http://api.asmr-100.com/").unwrap(), MIRRORS[1]);
    for bad in [
        "https://me:secret@asmr.one",
        "https://asmr.one:8443/",
        "ftp://foo/bar",
        "https://asmr.one/sub",
        "https://nas.test/?key=value",
    ] {
        assert!(normalize(bad).is_err());
    }
    let proxy = "http://192.168.0.2:8888/kikoeru";
    assert_eq!(
        resolve_resource(proxy, "/api/media/42").unwrap(),
        "http://192.168.0.2:8888/kikoeru/api/media/42"
    );
    assert_eq!(
        resolve_resource(proxy, "/media/42").unwrap(),
        "http://192.168.0.2:8888/media/42"
    );
    assert!(api_resource(proxy, &format!("{proxy}/api/media/42")));
    assert!(!api_resource(proxy, "http://192.168.0.2:8888/api/media/42"));
    for bad in [
        "file:///a.mp3",
        "https://attacker.invalid",
        "https://user@raw.kiko-play-niptan.one/42",
        "https://fast.kiko-play-niptan.one.evil.example/media",
        "http://fast.kiko-play-niptan.one/media",
    ] {
        assert!(!is_allowed_resource(MIRRORS[0], bad));
    }
    let cdn = "https://fast.kiko-play-niptan.one/media";
    assert!(is_allowed_resource(MIRRORS[0], cdn));
    assert!(!api_resource(MIRRORS[0], cdn));
    assert!(!is_allowed_resource(proxy, cdn));
    for raw in ["x".repeat(crate::media::MAX_URL + 1), "啊".repeat(4_096)] {
        assert!(resolve_resource(proxy, &raw).is_err());
    }
}

#[tokio::test]
async fn asmr_covers_retain_exact_paths_and_recheck_grants_after_memory_pressure() {
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let base = MIRRORS[0];
    let root = {
        let db = database(&core).unwrap();
        let summary = library::upsert_remote(&db, base, "ASMR", true).unwrap();
        Root::from_db(&db, summary["id"].as_u64().unwrap()).unwrap()
    };
    let canonical = format!("{base}/api/cover/42.jpg?type=main");
    let paths = [
        canonical.clone(),
        format!("{base}/api/cover/043.jpg?type=main"),
        format!("{base}/api/cover/44.jpg?type=main&sig=secret%2Bx%3D"),
        format!("https://{}/covers/45.jpg?sig=secret%3D", CDN[0]),
        format!("{base}/custom/46.png"),
    ];
    let works = paths
        .iter()
        .enumerate()
        .map(|(i, url)| {
            json!({
                "id":42+i,"mainCoverUrl":url
            })
        })
        .collect::<Vec<_>>();
    let page = catalog::page(&core, &root, json!({"works":works}), 1, 50).unwrap();
    let handle = |i: usize| page["items"][i]["coverPath"].as_str().unwrap();
    assert_eq!(core.media_stats()["remoteRoutes"], 4);
    assert!(handle(0).ends_with("/file.jpg"));
    core.handle_memory_pressure();
    for (i, url) in paths.iter().enumerate() {
        assert_eq!(core.durable_url(handle(i)).as_ref(), Some(url));
        assert!(!handle(i).contains("secret"));
    }
    // A fresh sign-in cannot use either the compact cover or the old sealed
    // handles, even when the new account has its own identical URL grants.
    let new = {
        let db = database(&core).unwrap();
        db.execute(
            "INSERT INTO kikoeru_accounts VALUES (?1,'other',x'01')",
            [base],
        )
        .unwrap();
        Root::from_db(&db, root.id).unwrap()
    };
    let fresh = catalog::page(&core, &new, json!({"works":works}), 1, 50).unwrap();
    for i in 0..paths.len() {
        assert_ne!(fresh["items"][i]["coverPath"], handle(i));
        assert!(core.durable_url(handle(i)).is_none());
        assert!(core
            .dispatch(
                "mediaCache:resolve",
                json!({"url":handle(i),"workId":page["items"][i]["id"]})
            )
            .await
            .is_err());
        assert_eq!(
            core.http.get(handle(i)).send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
    }
}

#[tokio::test]
async fn actual_gateway_serves_the_verified_work_and_subtitles_with_auth() {
    let site=Site::new(|req|{
        match req.path.as_str() {
            "/mount/api/health"=>"OK".into_response(),
            "/mount/api/version"=>StatusCode::UNAUTHORIZED.into_response(),
            "/mount/api/auth/me" if req.method==Method::POST && req.body==json!({"name":"listener","password":"test-pass"}) =>
                Json(json!({"token":"test-access"})).into_response(),
            "/signed/lyrics" if req.token.is_empty()=>"[00:01.00]第一句\n[00:02.50]第二句".into_response(),
            _ if req.token!="Bearer test-access"=>StatusCode::UNAUTHORIZED.into_response(),
            "/mount/api/works?page=1&pageSize=1"=>Json(json!({"works":[]})).into_response(),
            "/mount/api/works?page=1&pageSize=50"=>Json(json!({
                "works":[{"id":42,"title":"测试作品","lyric_status":"local","circle":{"name":"作者"},
                    "memo":{"duration":{"a.mp3":4,"movie.mp4":2.25},"totalDuration":6.25}}],
                "pagination":{"currentPage":1,"pageSize":50,"totalCount":51}
            })).into_response(),
            "/mount/api/tracks/42"=>Json(json!([{"type":"folder","title":"本篇","children":[
                {"type":"audio","title":"Track01.mp3","hash":"42/1","duration":4.001,"mediaStreamUrl":"/api/media/stream/42/1"},
                {"type":"text","title":"Track01.lrc","hash":"42/2","mediaDownloadUrl":"/api/media/download/42/2"},
                {"type":"audio","title":"movie.mp4","hash":"42/3","mediaStreamUrl":"/api/media/stream/42/3"},
                {"type":"image","title":"image.png","hash":"42/4","mediaStreamUrl":"/api/media/stream/42/4"}
            ]}])).into_response(),
            "/mount/api/media/stream/42/1" if req.range.starts_with("bytes=0-")=>
                (StatusCode::PARTIAL_CONTENT,[(header::CONTENT_TYPE,"audio/mpeg"),(header::CONTENT_RANGE,"bytes 0-7/8")],"abcdefgh").into_response(),
            "/mount/api/media/download/42/2"=>axum::response::Redirect::temporary("/signed/lyrics").into_response(),
            _=>StatusCode::NOT_FOUND.into_response(),
        }
    }).await;
    let temp = tempdir().unwrap();
    let open = || Core::with_key_source(temp.path().into(), || Ok([17; 32])).unwrap();
    let core = open();
    core.start_media().await.unwrap();
    let connected = core
        .dispatch(
            "kikoeru:connect",
            json!({
                "serverUrl":format!("{}/mount/works",site.base),
                "username":" listener ","password":"test-pass",
            }),
        )
        .await
        .unwrap();
    let root = &connected["root"]["id"];
    assert_eq!(connected["probe"]["online"], true);
    assert!(!connected.to_string().contains("test-pass"));
    let accounts = core
        .dispatch("kikoeru:accounts", Value::Null)
        .await
        .unwrap();
    assert_eq!(accounts[0]["username"], "listener");
    assert_eq!(accounts[0]["hasSavedPassword"], true);
    assert!(!accounts.to_string().contains("test-access"));
    let page = core
        .dispatch("kikoeru:listWorks", json!({"rootId":root}))
        .await
        .unwrap();
    let work = &page["items"][0];
    let id = work["id"].as_str().unwrap();
    assert_eq!(work["metadataJson"]["durationMs"], 6250);
    assert_eq!(work["audioCount"], 1);
    assert_eq!(work["mediaFiles"], json!([]));
    assert_eq!(page["totalPages"], 2);
    assert_eq!(
        core.durable_url(work["coverPath"].as_str().unwrap()),
        Some(format!("{}/mount/api/cover/42", site.base))
    );
    assert!(!site.calls().iter().any(|r| r.path.contains("tracks")));
    let tracks = core
        .dispatch("kikoeru:getTracks", json!({"rootId":root,"workId":"42"}))
        .await
        .unwrap();
    assert_eq!(
        (
            tracks["audioCount"].as_u64(),
            tracks["videoCount"].as_u64(),
            tracks["imageCount"].as_u64()
        ),
        (Some(1), Some(1), Some(1))
    );
    assert!(!tracks.to_string().contains("test-access"));
    let track = &tracks["mediaFiles"][0];
    assert_eq!(track["durationMs"], 4001);
    assert_eq!(track["matchedSubtitle"], tracks["subtitleFiles"][0]);
    assert_eq!(track["matchedSubtitle"]["relativePath"], "本篇/Track01.lrc");
    let url = track["url"].as_str().unwrap();
    assert!(authorize(&core, url, Some("kikoeru:root-1:43"))
        .await
        .is_err());
    assert!(
        authorize(&core, &format!("{}/mount/api/auth/me", site.base), Some(id))
            .await
            .is_err()
    );
    let addr = core
        .dispatch("mediaCache:resolve", json!({"url":url,"workId":id}))
        .await
        .unwrap();
    let read = || {
        core.http
            .get(addr.as_str().unwrap())
            .header("Range", "bytes=2-4")
            .send()
    };
    let response = read().await.unwrap();
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(response.bytes().await.unwrap(), "cde");
    core.handle_memory_pressure();
    assert_eq!(
        core.dispatch("mediaCache:resolve", json!({"url":addr,"workId":id}))
            .await
            .unwrap(),
        addr
    );
    assert!(core
        .dispatch(
            "mediaCache:resolve",
            json!({"url":addr,"workId":"kikoeru:root-1:43"})
        )
        .await
        .is_err());
    assert_eq!(read().await.unwrap().bytes().await.unwrap(), "cde");
    assert_eq!(
        site.calls()
            .iter()
            .filter(|call| call.path.ends_with("/stream/42/1"))
            .count(),
        1
    );
    let parsed = core
        .dispatch(
            "subtitle:parse",
            json!({"path":track["matchedSubtitle"]["path"]}),
        )
        .await
        .unwrap();
    assert!(parsed.to_string().contains("第一句"));
    let requests = site.calls();
    assert!(requests
        .iter()
        .any(|r| r.path == "/signed/lyrics" && r.token.is_empty()));
    assert!(requests
        .iter()
        .any(|r| r.path.ends_with("/download/42/2") && r.token == "Bearer test-access"));
    drop(core);
    let core = open();
    core.start_media().await.unwrap();
    let restored = core
        .dispatch("mediaCache:resolve", json!({"url":url,"workId":id}))
        .await
        .unwrap();
    assert_ne!(restored, addr);
    let replay = core
        .http
        .get(restored.as_str().unwrap())
        .header("Range", "bytes=2-4")
        .send()
        .await
        .unwrap();
    assert_eq!(replay.bytes().await.unwrap(), "cde");
    assert_eq!(
        site.calls()
            .iter()
            .filter(|call| call.path.ends_with("/stream/42/1"))
            .count(),
        1
    );
    assert_eq!(
        authorize(&core, url, Some(id)).await.unwrap().0.as_deref(),
        Some("test-access")
    );
    database(&core)
        .unwrap()
        .execute("UPDATE library_roots SET status='removed'", [])
        .unwrap();
    assert!(authorize(&core, url, None).await.is_err());
}

#[tokio::test]
async fn asmr_detail_inventory_checks_only_the_active_root_and_an_exact_unique_code() {
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/auth/me" => Json(json!({"token":"catalog-login"})).into_response(),
        "/api/works?page=1&pageSize=1" => Json(json!({"works":[]})).into_response(),
        path if path.starts_with("/api/search/RJ") => {
            assert_eq!(req.token, "Bearer catalog-login");
            let code = path["/api/search/".len()..].split('?').next().unwrap();
            let rows = match code {
                "RJ123456" => json!([{"id":123456,"title":"Selected"},{"id":456789,"title":"Translation"}]),
                "RJ123457" => json!([{"id":42,"rjCode":"RJ123457"},{"id":56,"product_id":"RJ123457"}]),
                "RJ123458" => json!([{"id":123458,"source_type":"BJ"}]),
                "RJ123459" => json!([{"id":123459,"rjCode":"RJ123459","source_id":"RJ999999"}]),
                "RJ123460" => json!([]),
                "RJ123461" => return StatusCode::BAD_GATEWAY.into_response(),
                _ => json!([{"id":123462}]),
            };
            let total = if code == "RJ123462" { 3 } else { rows.as_array().unwrap().len() };
            Json(json!({"works":rows, "pagination":{"currentPage":1,"pageSize":100,"totalCount":total}})).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }).await;
    let server = core
        .dispatch(
            "kikoeru:connect",
            json!({"serverUrl":site.base,"username":"test","password":"example"}),
        )
        .await
        .unwrap();
    let root = server["root"]["id"].as_u64().unwrap();
    let lookup = |code: &str| {
        core.dispatch(
            "nasDownload:inventory",
            json!({"workId":code, "kikoeruRootId":root, "includeDownloader":false}),
        )
    };
    let found = lookup("rj123456").await.unwrap();
    assert_eq!(found["kikoeru"]["state"], "found");
    assert_eq!(
        found["kikoeru"]["work"]["id"],
        format!("kikoeru:root-{root}:123456")
    );
    assert_eq!(found["indexed"], true);
    let calls = site.calls();
    assert_eq!(
        calls
            .iter()
            .filter(|req| req.path.starts_with("/api/search"))
            .count(),
        1
    );
    assert!(!calls
        .iter()
        .any(|req| req.path.starts_with("/api/work/") || req.path.starts_with("/api/tracks/")));
    for code in ["RJ123457", "RJ123458", "RJ123459", "RJ123462"] {
        let result = lookup(code).await.unwrap();
        assert_eq!(result["kikoeru"]["state"], "conflict");
        assert_eq!(result["state"], "unknown");
    }
    assert_eq!(
        lookup("RJ123460").await.unwrap()["kikoeru"]["state"],
        "missing"
    );
    assert_eq!(
        lookup("RJ123461").await.unwrap()["kikoeru"]["state"],
        "unavailable"
    );
    database(&core)
        .unwrap()
        .execute("UPDATE library_roots SET status='removed'", [])
        .unwrap();
    assert!(lookup("RJ123456").await.is_err());
}

async fn nas_site(token: &'static str) -> Site {
    Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/auth/me" => Json(json!({"token":token})).into_response(),
        _ if req.token != format!("Bearer {token}") => StatusCode::UNAUTHORIZED.into_response(),
        "/api/works?page=1&pageSize=1" => Json(json!({"works":[]})).into_response(),
        "/api/work/42" => Json(json!({"id":42})).into_response(),
        "/api/work/43" => "null".into_response(),
        "/api/work/44" => "<html>".into_response(),
        "/api/work/45" => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        "/api/search/RJ000045?page=1&pageSize=100" => {
            Json(json!({"works":[],"pagination":{"currentPage":1,"totalCount":2}})).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await
}

#[tokio::test]
async fn legacy_http_profile_stays_editable_and_cannot_replace_a_working_primary() {
    let dir = tempdir().unwrap();
    let legacy = "http://nas.local:8888/k";
    let id = {
        let core = Core::open(dir.path().into()).unwrap();
        let db = database(&core).unwrap();
        // Simulate a profile stored by the old version, before URL validation.
        db.execute(
            "INSERT INTO kikoeru_accounts VALUES (?1,'listener',x'00')",
            [legacy],
        )
        .unwrap();
        db.query_row(
            "INSERT INTO library_roots(type,path,name,updated_at) VALUES ('kikoeru',?1,'old',1) RETURNING id",
            [legacy], |r| r.get::<_, u64>(0),
        ).unwrap()
    };
    let core = Core::open(dir.path().into()).unwrap();
    let accounts = core
        .dispatch("kikoeru:accounts", Value::Null)
        .await
        .unwrap();
    assert_eq!(
        accounts,
        json!([{"serverUrl":legacy,"username":"listener","hasSavedPassword":false}])
    );
    let site = nas_site("fresh").await;
    let connect = |payload| core.dispatch("kikoeru:connect", payload);
    let mut payload = json!({"rootId":id,"serverUrl":site.base,"switchSource":true});
    assert!(connect(payload.clone()).await.is_err());
    assert!(site
        .calls()
        .iter()
        .all(|call| call.token.is_empty() && call.path != "/api/auth/me"));
    assert_eq!(
        Root::from_db(&database(&core).unwrap(), id).unwrap().base,
        legacy
    );
    payload["username"] = json!("listener");
    payload["password"] = json!("new-password");
    let result = connect(payload).await.unwrap();
    let root = &result["root"];
    assert_eq!(root["path"], site.base);
    assert_ne!(root["id"], id);
    database(&core)
        .unwrap()
        .execute(
            "INSERT INTO kikoeru_routes VALUES (?1,?2,'listener',?3)",
            params![
                root["id"].as_u64().unwrap(),
                site.base,
                json!({"mode":"alternate","alternate":legacy}).to_string()
            ],
        )
        .unwrap();
    let routes = core
        .dispatch(
            "routes:get",
            json!({"service":"kikoeru","primary":site.base}),
        )
        .await
        .unwrap();
    assert_eq!(routes["alternate"], "");
    assert_eq!(routes["choices"], json!([]));
    assert_eq!(routes["mode"], "auto");
    let saved = core
        .dispatch("kikoeru:accounts", Value::Null)
        .await
        .unwrap();
    assert_eq!(saved[0], accounts[0]);
    assert_eq!(saved[1]["hasSavedPassword"], true);
}

#[tokio::test]
async fn inventory_skips_the_previous_nas_and_switching_back_recovers_its_session() {
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    let first = nas_site("first").await;
    let second = nas_site("second").await;
    let original = core
        .dispatch(
            "kikoeru:connect",
            json!({
                "serverUrl":first.base, "username":"listener", "password":"example"
            }),
        )
        .await
        .unwrap();
    let id = &original["root"]["id"];
    let asmr = library::upsert_remote(&database(&core).unwrap(), MIRRORS[0], "ASMR", true).unwrap();
    let switched = core.dispatch("kikoeru:connect", json!({
        "rootId":id, "switchSource":true, "serverUrl":second.base, "username":"user", "password":"example"
    })).await.unwrap();
    let current = &switched["root"]["id"];
    assert_ne!(current, id);
    let lookup = |code: &str| core.dispatch("nasDownload:inventory", json!({"workId":code}));
    let previous_calls = first.calls().len();
    for (code, expected) in [
        ("rj000042", "exists"),
        ("RJ43", "unknown"),
        ("RJ44", "unknown"),
        ("RJ45", "unknown"),
        ("RJ46", "missing"),
    ] {
        assert_eq!(lookup(code).await.unwrap()["state"], expected, "{code}");
    }
    assert_eq!(first.calls().len(), previous_calls);
    let restored = core
        .dispatch(
            "kikoeru:connect",
            json!({
                "rootId":current, "switchSource":true, "serverUrl":first.base
            }),
        )
        .await
        .unwrap();
    assert_eq!(&restored["root"]["id"], id);
    assert_eq!(lookup("RJ42").await.unwrap()["state"], "exists");
    assert_eq!(
        first
            .calls()
            .iter()
            .filter(|r| r.path == "/api/auth/me")
            .count(),
        1
    );
    let roots = library::remote_roots(&database(&core).unwrap()).unwrap();
    assert!(roots.iter().any(|root| root == &asmr));
}

#[tokio::test]
async fn failed_account_write_rolls_back_the_route_and_saved_session() {
    let dir = tempdir().unwrap();
    let core = Core::open(dir.path().into()).unwrap();
    let first = nas_site("first").await;
    let second = nas_site("second").await;
    let original = core
        .dispatch(
            "kikoeru:connect",
            json!({
                "serverUrl":first.base, "username":"listener", "password":"example"
            }),
        )
        .await
        .unwrap();
    database(&core)
        .unwrap()
        .execute_batch(
            "CREATE TEMP TRIGGER reject_account AFTER INSERT ON kikoeru_accounts
         BEGIN SELECT RAISE(FAIL, 'test write failure'); END;",
        )
        .unwrap();
    let change = json!({"rootId":original["root"]["id"], "serverUrl":second.base,
        "username":"user","password":"example"});
    assert!(core
        .dispatch("kikoeru:connect", change.clone())
        .await
        .is_err());
    assert_eq!(
        library::remote_roots(&database(&core).unwrap()).unwrap(),
        vec![original["root"].clone()]
    );
    assert_eq!(token_for(&core, &first.base).as_deref(), Some("first"));
    assert_eq!(token_for(&core, &second.base), None);
    database(&core)
        .unwrap()
        .execute_batch("DROP TRIGGER reject_account")
        .unwrap();
    let changed = core.dispatch("kikoeru:connect", change).await.unwrap();
    assert_eq!(changed["root"]["id"], original["root"]["id"]);
    assert_eq!(changed["root"]["path"], second.base);
    assert_eq!(token_for(&core, &second.base).as_deref(), Some("second"));
}

#[tokio::test]
async fn late_rejections_after_switching_servers_do_not_log_into_the_previous_server() {
    let mut login_counts = Vec::new();
    for channel in ["kikoeru:listWorks", "nasDownload:inventory"] {
        let temp = tempdir().unwrap();
        let core = Core::open(temp.path().into()).unwrap();
        let next = nas_site("new").await;
        let other = core.clone();
        let destination = next.base.clone();
        let first = Site::new(move |req| match req.path.as_str() {
            "/api/health" => "OK".into_response(),
            "/api/auth/me" => Json(json!({"token":"old"})).into_response(),
            "/api/works?page=1&pageSize=1" => Json(json!({"works":[]})).into_response(),
            "/api/works?page=1&pageSize=50" | "/api/work/42" => {
                // Switching sources deliberately retains the previous login.
                library::upsert_remote(&database(&other).unwrap(), &destination, "next", false)
                    .unwrap();
                StatusCode::UNAUTHORIZED.into_response()
            }
            _ => StatusCode::NOT_FOUND.into_response(),
        })
        .await;
        let root = core
            .dispatch(
                "kikoeru:connect",
                json!({
                    "serverUrl":first.base,"username":"reader","password":"test"
                }),
            )
            .await
            .unwrap();
        let payload = if channel == "kikoeru:listWorks" {
            json!({"rootId":root["root"]["id"]})
        } else {
            json!({"workId":"RJ42"})
        };
        assert!(core.dispatch(channel, payload).await.is_err());
        login_counts.push(
            first
                .calls()
                .iter()
                .filter(|req| req.path == "/api/auth/me")
                .count(),
        );
    }
    assert_eq!(login_counts, [1, 1]);
}

#[tokio::test]
async fn inventory_stops_before_either_search_fallback_when_the_source_or_user_changes() {
    use tokio::sync::Notify;
    const DETAIL: &str = "/api/work/42";
    const SEARCH: &str = "/api/search/RJ000042?page=1&pageSize=100";
    for (switch_user, hold) in [
        (false, DETAIL),
        (true, DETAIL),
        (false, SEARCH),
        (true, SEARCH),
    ] {
        let temp = tempdir().unwrap();
        let core = Core::open(temp.path().into()).unwrap();
        let started = Arc::new(Notify::new());
        let resume = Arc::new(Notify::new());
        let gate = (started.clone(), resume.clone());
        let site = Site::new_async(move |req| {
            let (started, resume) = gate.clone();
            async move {
                if req.path == hold {
                    started.notify_one();
                    resume.notified().await;
                }
                match req.path.as_str() {
                    "/api/health" => "OK".into_response(),
                    "/api/auth/me" => Json(json!({"token":req.body["name"]})).into_response(),
                    "/api/works?page=1&pageSize=1" => Json(json!({"works":[]})).into_response(),
                    DETAIL => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
                    SEARCH if hold == SEARCH => StatusCode::NOT_FOUND.into_response(),
                    _ if req.path.starts_with("/api/search") => {
                        StatusCode::FORBIDDEN.into_response()
                    }
                    _ => StatusCode::NOT_FOUND.into_response(),
                }
            }
        })
        .await;
        let next = nas_site("other").await;
        let connect = |username: &str, server: &str| {
            core.dispatch(
                "kikoeru:connect",
                json!({"serverUrl":server,"username":username,"password":"test"}),
            )
        };
        connect("Alice", &site.base).await.unwrap();
        let (stale, _) = tokio::join!(
            core.dispatch("nasDownload:inventory", json!({"workId":"RJ42"})),
            async {
                tokio::time::timeout(Duration::from_secs(5), started.notified())
                    .await
                    .unwrap();
                connect("Bob", if switch_user { &site.base } else { &next.base })
                    .await
                    .unwrap();
                resume.notify_one();
            }
        );
        assert!(stale.unwrap_err().contains("来源或账号已切换"));
        let log = site.calls();
        let searches: Vec<_> = log
            .iter()
            .filter(|r| r.path.starts_with("/api/search"))
            .map(|r| (r.path.as_str(), r.token.as_str()))
            .collect();
        let expected = if hold == SEARCH {
            vec![(SEARCH, "Bearer Alice")]
        } else {
            vec![]
        };
        assert_eq!(searches, expected, "switch_user={switch_user}, hold={hold}");
        assert_eq!(
            log.iter().filter(|r| r.path == "/api/auth/me").count(),
            1 + usize::from(switch_user)
        );
    }
}

#[tokio::test]
async fn inventory_discards_a_late_missing_result_when_the_same_server_changes_account() {
    use tokio::sync::Notify;
    let started = Arc::new(Notify::new());
    let resume = Arc::new(Notify::new());
    let gate = (started.clone(), resume.clone());
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/auth/me" => Json(json!({"token":req.body["name"]})).into_response(),
        "/api/works?page=1&pageSize=1" => Json(json!({"works":[]})).into_response(),
        "/api/work/42" if req.token == "Bearer Alice" => {
            // Some servers signal missing works with an empty 200 response.
            let (started, resume) = gate.clone();
            axum::body::Body::from_stream(futures_util::stream::once(async move {
                started.notify_one();
                resume.notified().await;
                Ok::<_, std::convert::Infallible>("")
            }))
            .into_response()
        }
        "/api/work/42" if req.token == "Bearer Bob" => Json(json!({"id":42})).into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    let connect = |username: &str| {
        core.dispatch(
            "kikoeru:connect",
            json!({"serverUrl":site.base,"username":username,"password":"test"}),
        )
    };
    let first = connect("Alice").await.unwrap();
    let lookup = || core.dispatch("nasDownload:inventory", json!({"workId":"RJ42"}));
    let (stale, _) = tokio::join!(lookup(), async {
        tokio::time::timeout(Duration::from_secs(5), started.notified())
            .await
            .unwrap();
        let next = connect("Bob").await.unwrap();
        assert_eq!(next["root"]["id"], first["root"]["id"]);
        resume.notify_one();
    });
    assert!(stale.unwrap_err().contains("来源或账号已切换"));
    assert_eq!(lookup().await.unwrap()["state"], "exists");
}

#[tokio::test]
async fn inventory_rechecks_the_download_profile_after_waiting_for_kikoeru() {
    use tokio::sync::Notify;
    for initially_configured in [true, false] {
        let temp = tempdir().unwrap();
        let core = Core::open(temp.path().into()).unwrap();
        let waiting = Arc::new(Notify::new());
        let answered = Arc::new(Notify::new());
        let resume = Arc::new(Notify::new());
        let gate = (waiting.clone(), answered.clone(), resume.clone());
        let first = AtomicBool::new(true);
        let site = Site::new_async(move |req| {
            let (waiting, answered, resume) = gate.clone();
            let hold = (req.path == "/api/work/42" || req.path.starts_with("/api/search/"))
                && first.swap(false, Ordering::SeqCst);
            async move {
                if hold {
                    waiting.notify_one();
                    resume.notified().await;
                }
                match req.path.as_str() {
                    "/api/status" => Json(json!({
                        "version":"1","proxyConfigured":true,"proxyOnline":true,"sourceOnline":true,
                        "kikoeruOnline":true,"libraryWritable":true,"freeBytes":1234,"message":null
                    }))
                    .into_response(),
                    "/api/inventory" if req.token == "Bearer old-token" => {
                        answered.notify_one();
                        Json(
                            json!({"workId":"RJ000042","state":"exists","inLibrary":true,
                            "indexed":true,"destination":"old-nas","job":null,"message":null}),
                        )
                        .into_response()
                    }
                    "/api/inventory" => Json(
                        json!({"workId":"RJ000042","state":"missing","inLibrary":false,
                        "indexed":false,"destination":null,"job":null,"message":null}),
                    )
                    .into_response(),
                    "/api/search/RJ000042?page=1&pageSize=100" => {
                        Json(json!({"works":[]})).into_response()
                    }
                    _ => StatusCode::NOT_FOUND.into_response(),
                }
            }
        })
        .await;
        let root =
            library::upsert_remote(&database(&core).unwrap(), &site.base, "NAS", false).unwrap();
        let configure = |token: &str| {
            core.dispatch(
                "nasDownload:configure",
                json!({
                    "serviceUrl":site.base,"token":token
                }),
            )
        };
        let mut query = json!({"workId":"RJ42"});
        if initially_configured {
            configure("old-token").await.unwrap();
        } else {
            query["kikoeruRootId"] = root["id"].clone();
            query["includeDownloader"] = json!(true);
        }
        let (stale, _) = tokio::join!(
            core.dispatch("nasDownload:inventory", query.clone()),
            async {
                tokio::time::timeout(Duration::from_secs(5), waiting.notified())
                    .await
                    .unwrap();
                if initially_configured {
                    tokio::time::timeout(Duration::from_secs(5), answered.notified())
                        .await
                        .unwrap();
                    // The download service finishes before the catalog lookup does.
                    tokio::time::sleep(Duration::from_millis(120)).await;
                }
                configure("new-token").await.unwrap();
                resume.notify_one();
            }
        );
        assert!(stale.unwrap_err().contains("下载服务配置已变更"));
        assert_eq!(
            core.dispatch("nasDownload:inventory", query).await.unwrap()["state"],
            "missing"
        );
        drop(core);
        // A catalog-only lookup does not require opening the downloader credential store.
        let locked =
            Core::with_key_source(temp.path().into(), || panic!("unexpected key access")).unwrap();
        let selected = locked
            .dispatch(
                "nasDownload:inventory",
                json!({
                    "workId":"RJ42","kikoeruRootId":root["id"],"includeDownloader":false
                }),
            )
            .await
            .unwrap();
        assert_eq!(selected["kikoeru"]["state"], "missing");
    }
}

#[tokio::test]
async fn inventory_keeps_empty_status_and_search_fallback_after_one_renewal() {
    for (rejection, status) in [
        (401, 200),
        (401, 404),
        (401, 500),
        (401, 401),
        (403, 200),
        (403, 403),
    ] {
        let dir = tempdir().unwrap();
        let core = Core::open(dir.path().into()).unwrap();
        let login = AtomicUsize::new(0);
        let site = Site::new(move |req| match req.path.as_str() {
            "/api/health" => "OK".into_response(),
            "/api/auth/me" => {
                Json(json!({"token":format!("test-{}",login.fetch_add(1,Ordering::SeqCst))}))
                    .into_response()
            }
            "/api/works?page=1&pageSize=1" => Json(json!({"works":[]})).into_response(),
            "/api/work/123456" if req.token == "Bearer test-0" => {
                StatusCode::from_u16(rejection).unwrap().into_response()
            }
            "/api/work/123456" => StatusCode::from_u16(status).unwrap().into_response(),
            "/api/search/RJ123456?page=1&pageSize=100" => {
                Json(json!({"works":[],"pagination":{"currentPage":1,"totalCount":0}}))
                    .into_response()
            }
            _ => StatusCode::NOT_FOUND.into_response(),
        })
        .await;
        core.dispatch(
            "kikoeru:connect",
            json!({"serverUrl":site.base,"username":"test","password":"example"}),
        )
        .await
        .unwrap();
        let result = core
            .dispatch("nasDownload:inventory", json!({"workId":"RJ123456"}))
            .await
            .unwrap();
        assert_eq!(
            result["state"],
            if matches!(status, 401 | 403) {
                "unknown"
            } else {
                "missing"
            },
            "first response {rejection}, after renewal {status}"
        );
        let calls = site.calls();
        assert_eq!(calls.iter().filter(|r| r.path == "/api/auth/me").count(), 2);
        assert_eq!(
            calls
                .iter()
                .filter(|r| r.path.starts_with("/api/search/"))
                .count(),
            usize::from(status == 500)
        );
        assert_eq!(
            calls
                .iter()
                .filter(|r| r.path == "/api/work/123456")
                .map(|r| r.token.as_str())
                .collect::<Vec<_>>(),
            vec!["Bearer test-0", "Bearer test-1"]
        );
    }
}

#[tokio::test]
async fn gateway_renews_rejected_reads_once_without_authorizing_redirects_or_other_accounts() {
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let other = core.clone();
    let logins = AtomicUsize::new(0);
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/auth/me" => {
            let number = logins.fetch_add(1, Ordering::SeqCst);
            Json(json!({"token":format!("session-{number}")})).into_response()
        }
        "/api/works?page=1&pageSize=1" => Json(json!({"works":[]})).into_response(),
        "/api/works?page=1&pageSize=50" => Json(json!({"works":[{"id":42}]})).into_response(),
        "/api/tracks/42" => Json(json!([
            {"type":"audio","title":"a.mp3","hash":"1","mediaStreamUrl":"/api/media/a"},
            {"type":"text","title":"a.lrc","hash":"2","mediaStreamUrl":"/api/media/lyrics"},
            {"type":"image","title":"a.jpg","hash":"3","mediaStreamUrl":"/api/media/picture"},
            {"type":"image","title":"b.jpg","hash":"4","mediaStreamUrl":"/api/media/redirect"},
            {"type":"image","title":"c.jpg","hash":"5","mediaStreamUrl":"/api/media/switch"}
        ]))
        .into_response(),
        "/api/cover/42" if req.token == "Bearer session-1" => "cover".into_response(),
        "/api/media/lyrics" if req.token == "Bearer session-2" => "[00:00.00]测试".into_response(),
        "/api/media/lyrics" | "/api/media/picture" => StatusCode::FORBIDDEN.into_response(),
        "/api/media/a" if req.token == "Bearer session-3" => (
            StatusCode::PARTIAL_CONTENT,
            [
                (header::CONTENT_TYPE, "audio/mpeg"),
                (header::CONTENT_RANGE, "bytes 0-7/8"),
            ],
            "abcdefgh",
        )
            .into_response(),
        "/api/media/redirect" => axum::response::Redirect::temporary("/api/signed").into_response(),
        "/api/media/switch" => {
            database(&other)
                .unwrap()
                .execute("UPDATE library_roots SET status='removed'", [])
                .unwrap();
            StatusCode::UNAUTHORIZED.into_response()
        }
        _ => StatusCode::UNAUTHORIZED.into_response(),
    })
    .await;
    let connected = core
        .dispatch(
            "kikoeru:connect",
            json!({
                "serverUrl":site.base,"username":"listener","password":"demo"
            }),
        )
        .await
        .unwrap();
    let root = &connected["root"]["id"];
    let page = core
        .dispatch("kikoeru:listWorks", json!({"rootId":root}))
        .await
        .unwrap();
    let tracks = core
        .dispatch("kikoeru:getTracks", json!({"rootId":root,"workId":42}))
        .await
        .unwrap();
    let work = &page["items"][0];
    let files = &tracks["mediaFiles"];
    let get = |url: &Value| core.http.get(url.as_str().unwrap());

    let cover = get(&work["coverPath"]).send().await.unwrap();
    assert_eq!(cover.text().await.unwrap(), "cover");
    let cues = core
        .dispatch(
            "subtitle:parse",
            json!({"path":tracks["subtitleFiles"][0]["path"]}),
        )
        .await
        .unwrap();
    assert!(cues.to_string().contains("测试"));
    let audio = core
        .dispatch(
            "mediaCache:resolve",
            json!({"workId":work["id"],"url":files[0]["url"]}),
        )
        .await
        .unwrap();
    let response = get(&audio)
        .header(header::RANGE, "bytes=2-4")
        .send()
        .await
        .unwrap();
    assert_eq!(response.bytes().await.unwrap(), "cde");

    let denied = core
        .http
        .head(files[1]["url"].as_str().unwrap())
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    let redirected = get(&files[2]["url"]).send().await.unwrap();
    assert_eq!(redirected.status(), StatusCode::UNAUTHORIZED);
    let switched = get(&files[3]["url"]).send().await.unwrap();
    assert_eq!(switched.status(), StatusCode::FORBIDDEN);
    let calls = site.calls();
    let requests = |path: &str| {
        calls
            .iter()
            .filter(|call| call.path == path)
            .cloned()
            .collect::<Vec<_>>()
    };
    assert_eq!(requests("/api/auth/me").len(), 5);
    assert_eq!(requests("/api/cover/42").len(), 2);
    assert_eq!(requests("/api/media/lyrics").len(), 2);
    let ranges = requests("/api/media/a");
    assert_eq!(ranges.len(), 2);
    assert!(!ranges[0].range.is_empty());
    assert_eq!(ranges[0].range, ranges[1].range);
    let pictures = requests("/api/media/picture");
    assert_eq!(pictures.len(), 2);
    assert!(pictures.iter().all(|r| r.method == Method::HEAD));
    let signed = requests("/api/signed");
    assert_eq!(signed.len(), 1);
    assert!(signed[0].token.is_empty());
    assert_eq!(requests("/api/media/switch").len(), 1);
}

#[tokio::test]
async fn concurrent_expiry_renews_once_and_rejected_login_preserves_current_account() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let record = attempts.clone();
    let site = Site::new(move |call| match call.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/version" => Json(json!({"version":{"current":"1.2.3"}})).into_response(),
        "/api/auth/me" if call.body["name"] == "invalid" => {
            StatusCode::UNPROCESSABLE_ENTITY.into_response()
        }
        "/api/auth/me" => {
            let token = if record.fetch_add(1, Ordering::SeqCst) == 0 {
                "header.eyJleHAiOjF9.signature"
            } else {
                "current"
            };
            Json(json!({"token":token})).into_response()
        }
        path if path.starts_with("/api/works") => Json(json!({"works":[]})).into_response(),
        "/api/tags" if call.token == "Bearer current" => {
            Json(json!([{"id":"24","name":" 雨 ","count":"2"}])).into_response()
        }
        _ => StatusCode::UNAUTHORIZED.into_response(),
    })
    .await;
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    let connect = |name: &str| {
        core.dispatch(
            "kikoeru:connect",
            json!({"serverUrl":site.base,"username":name,"password":"demo"}),
        )
    };
    let connected = connect("listener").await.unwrap();
    assert_eq!(connected["probe"]["version"], "1.2.3");
    let query = || {
        core.dispatch(
            "kikoeru:listTags",
            json!({"rootId":connected["root"]["id"]}),
        )
    };
    let (a, b, c) = tokio::join!(query(), query(), query());
    for result in [a, b, c] {
        assert_eq!(result.unwrap(), json!([{"id":24,"name":"雨","count":2}]));
    }
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    assert!(connect("invalid")
        .await
        .unwrap_err()
        .starts_with("KIKOERU_ERROR:auth_required:"));
    assert_eq!(token_for(&core, &site.base).as_deref(), Some("current"));
    let accounts = core
        .dispatch("kikoeru:accounts", Value::Null)
        .await
        .unwrap();
    assert_eq!(accounts[0]["username"], "listener");
    assert_eq!(accounts.as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn forbidden_get_replays_once_but_not_post_and_cross_mount_redirects_are_denied() {
    let site = Site::new(|call| match call.path.as_str() {
        "/k/api/health" => "OK".into_response(),
        "/k/api/version" => Json(json!("legacy")).into_response(),
        "/k/api/auth/me" => Json(json!({"token":"active"})).into_response(),
        path if path.starts_with("/k/api/works") => Json(json!({"works":[]})).into_response(),
        "/k/api/redirect" => {
            axum::response::Redirect::temporary("/other/api/private").into_response()
        }
        _ => StatusCode::FORBIDDEN.into_response(),
    })
    .await;
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    let base = format!("{}/k", site.base);
    let response = core
        .dispatch(
            "kikoeru:connect",
            json!({"serverUrl":base,"username":"A","password":"demo"}),
        )
        .await
        .unwrap();
    let root = Root::from_db(
        &database(&core).unwrap(),
        response["root"]["id"].as_u64().unwrap(),
    )
    .unwrap();
    assert!(get_json(&core, &base, "/api/redirect").await.is_err());
    assert!(!site
        .calls()
        .iter()
        .any(|call| call.path.starts_with("/other")));
    assert!(get_json(&core, &base, "/api/protected")
        .await
        .unwrap_err()
        .starts_with("KIKOERU_ERROR:auth_required:"));
    assert!(
        session::request(&core, &root, "/api/playlist/post", Some(&json!({"id":"1"})))
            .await
            .is_err()
    );
    let calls = site.calls();
    assert_eq!(
        calls
            .iter()
            .filter(|call| call.path.ends_with("/protected"))
            .count(),
        2
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call.path.ends_with("/auth/me"))
            .count(),
        2
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call.path.ends_with("/post"))
            .count(),
        1
    );
}

#[tokio::test]
async fn website_account_validation_and_private_root_rejection_before_network() {
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    let root = library::upsert_remote(&database(&core).unwrap(), MIRRORS[0], "ASMR", true).unwrap();
    let args = json!({"rootId":root["id"],"username":"other"});
    assert!(core
        .dispatch("asmrPlaylists:get", args)
        .await
        .unwrap_err()
        .starts_with("KIKOERU_ERROR:auth_required:"));
    let server = library::upsert_remote(
        &database(&core).unwrap(),
        "http://127.0.0.1:1",
        "NAS",
        false,
    )
    .unwrap();
    let args = json!({"rootId":server["id"],"username":"test"});
    assert!(core
        .dispatch("asmrPlaylists:sync", args)
        .await
        .unwrap_err()
        .starts_with("KIKOERU_ERROR:incompatible:"));
}

#[tokio::test]
async fn network_failure_and_missing_safe_storage_do_not_store_or_submit_credentials() {
    let failed = Arc::new(AtomicBool::new(true));
    let state = failed.clone();
    let site = Site::new(move |call| match call.path.as_str() {
        "/api/health" if state.load(Ordering::SeqCst) => {
            StatusCode::from_u16(522).unwrap().into_response()
        }
        "/api/health" => "OK".into_response(),
        "/api/version" => Json(json!("valid")).into_response(),
        _ => StatusCode::BAD_REQUEST.into_response(),
    })
    .await;
    let temp = tempdir().unwrap();
    let core =
        Core::with_key_source(temp.path().into(), || Err("钥匙串已锁定".to_string())).unwrap();
    let connect = || {
        core.dispatch(
            "kikoeru:connect",
            json!({"serverUrl":site.base,"username":"A","password":"demo"}),
        )
    };
    assert!(connect()
        .await
        .unwrap_err()
        .starts_with("KIKOERU_ERROR:offline:"));
    failed.store(false, Ordering::SeqCst);
    assert!(connect().await.unwrap_err().contains("钥匙串"));
    assert!(site.calls().iter().all(|call| call.method == Method::GET));
    assert!(library::remote_roots(&database(&core).unwrap())
        .unwrap()
        .is_empty());
}

/// Opt-in only. This test opens a disposable database, never imports
/// credentials and reports only endpoint success and row counts.
#[tokio::test]
#[ignore = "requires anonymous public ASMR.one API access"]
async fn anonymous_public_asmr_smoke() {
    let temp = tempdir().unwrap();
    let core = Core::with_key_source(
        temp.path().into(),
        || Err("匿名测试禁止使用登录信息".into()),
    )
    .unwrap();
    let nodes = core
        .dispatch("kikoeru:asmrProbe", json!({"force":true}))
        .await
        .unwrap();
    let mut online: Vec<_> = nodes
        .as_array()
        .unwrap()
        .iter()
        .filter(|v| v["status"] == "online")
        .collect();
    online.sort_by_key(|item| item["latencyMs"].as_u64().unwrap());
    eprintln!(
        "Anonymous API nodes online: {}/{}",
        online.len(),
        MIRRORS.len()
    );
    let base = online
        .first()
        .and_then(|r| r["serverUrl"].as_str())
        .unwrap_or(MIRRORS[2]);
    let result = core
        .dispatch("kikoeru:connect", json!({"serverUrl":base}))
        .await
        .unwrap();
    let root = result["root"]["id"].as_u64().unwrap();
    let works=core.dispatch("kikoeru:listWorks",json!({"rootId":root,"page":1,"pageSize":2,"sort":"updated","order":"desc","subtitle":"all"})).await.unwrap();
    let items = works["items"].as_array().unwrap();
    eprintln!("Works returned: {}", items.len());
    assert!(items
        .iter()
        .all(|w| w["mediaFiles"].as_array().is_some_and(Vec::is_empty)));
    let tags = core
        .dispatch("kikoeru:listTags", json!({"rootId":root}))
        .await
        .unwrap();
    eprintln!("Tags returned: {}", tags.as_array().unwrap().len());
    let work_id = &items.first().unwrap()["metadataJson"]["kikoeruWorkId"];
    let args = json!({"rootId":root,"workId":work_id});
    let detail = core
        .dispatch("kikoeru:getWork", args.clone())
        .await
        .unwrap();
    assert!(detail["metadataJson"]["kikoeruWorkId"] == *work_id);
    let tracks = core.dispatch("kikoeru:getTracks", args).await.unwrap();
    eprintln!(
        "Detail valid, media rows: {}, subtitle rows: {}",
        tracks["mediaFiles"].as_array().unwrap().len(),
        tracks["subtitleFiles"].as_array().unwrap().len()
    );
}

#[tokio::test]
async fn card_previews_are_smaller_and_scoped_but_detail_keeps_the_original() {
    let mut jpeg = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(1440, 1080)
        .write_to(&mut jpeg, image::ImageFormat::Jpeg)
        .unwrap();
    let encoded = Bytes::from(jpeg.into_inner());
    let original = encoded.clone();
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/version" => Json("1.0").into_response(),
        path if path.starts_with("/api/works") => {
            Json(json!({"works":[{"id":42,"title":"海边"}]})).into_response()
        }
        "/api/cover/42" => {
            ([(header::CONTENT_TYPE, "image/jpeg")], encoded.clone()).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().to_owned()).unwrap();
    core.start_media().await.unwrap();
    let root = core
        .dispatch("kikoeru:connect", json!({"serverUrl":site.base}))
        .await
        .unwrap();
    let page = core
        .dispatch("kikoeru:listWorks", json!({"rootId":root["root"]["id"]}))
        .await
        .unwrap();
    let url = page["items"][0]["coverPath"].as_str().unwrap();
    let preview = format!("{}/preview.jpg", url.rsplit_once('/').unwrap().0);
    for _ in 0..2 {
        let bytes = core
            .http
            .get(&preview)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap();
        assert_eq!(image::load_from_memory(&bytes).unwrap().width(), 720);
    }
    assert_eq!(
        site.calls()
            .iter()
            .filter(|c| c.path == "/api/cover/42")
            .count(),
        1
    );
    assert_eq!(
        core.http
            .get(url)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap(),
        original
    );
    database(&core)
        .unwrap()
        .execute("UPDATE library_roots SET status='removed'", [])
        .unwrap();
    assert_eq!(
        core.http.get(preview).send().await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn covers_survive_restart_share_original_and_preview_and_respect_clear() {
    let mut png = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(45, 30)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    let encoded = Bytes::from(png.into_inner());
    let expected = encoded.clone();
    let mode = Arc::new(AtomicUsize::new(0));
    let server = mode.clone();
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/version" => Json("1.0").into_response(),
        path if path.starts_with("/api/works") => {
            Json(json!({"works":[{"id":42,"title":"测试"}]})).into_response()
        }
        "/api/cover/42" => match server.load(Ordering::SeqCst) {
            0 => StatusCode::BAD_GATEWAY.into_response(),
            1 => (
                [(header::CONTENT_TYPE, "image/jpeg")],
                vec![0xffu8, 0xd8, 0xff, 0xd9],
            )
                .into_response(),
            2 => (
                [
                    (header::CONTENT_TYPE, "image/png"),
                    (header::CACHE_CONTROL, "no-store"),
                ],
                encoded.clone(),
            )
                .into_response(),
            _ => ([(header::CONTENT_TYPE, "image/png")], encoded.clone()).into_response(),
        },
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let root = core
        .dispatch("kikoeru:connect", json!({"serverUrl":site.base}))
        .await
        .unwrap();
    let request = json!({"rootId":root["root"]["id"]});
    let list = core
        .dispatch("kikoeru:listWorks", request.clone())
        .await
        .unwrap();
    let original = list["items"][0]["coverPath"].as_str().unwrap();
    let preview = format!("{}/preview.jpg", original.rsplit_once('/').unwrap().0);
    let calls = || {
        site.calls()
            .iter()
            .filter(|c| c.path == "/api/cover/42")
            .count()
    };
    for step in 0..3 {
        mode.store(step, Ordering::SeqCst);
        let reply = core.http.get(&preview).send().await.unwrap();
        if step == 0 {
            assert_eq!(reply.status(), StatusCode::BAD_GATEWAY);
        }
        if step == 2 {
            assert_eq!(reply.bytes().await.unwrap(), expected);
        }
        assert_eq!(calls(), step + 1);
    }
    mode.store(3, Ordering::SeqCst);
    let (a, b) = tokio::join!(
        core.http.get(original).send(),
        core.http.get(&preview).send()
    );
    for reply in [a, b] {
        assert_eq!(reply.unwrap().bytes().await.unwrap(), expected);
    }
    assert_eq!(calls(), 4);
    drop(core);
    mode.store(0, Ordering::SeqCst);
    let reopened = Core::open(temp.path().into()).unwrap();
    reopened.start_media().await.unwrap();
    let list = reopened
        .dispatch("kikoeru:listWorks", request)
        .await
        .unwrap();
    let url = list["items"][0]["coverPath"].as_str().unwrap();
    assert_ne!(original, url);
    assert_eq!(
        reopened
            .http
            .get(url)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap(),
        expected
    );
    assert_eq!(calls(), 4);
    reopened
        .dispatch("mediaCache:clear", Value::Null)
        .await
        .unwrap();
    assert_eq!(
        reopened.http.get(url).send().await.unwrap().status(),
        StatusCode::BAD_GATEWAY
    );
    assert_eq!(calls(), 5);
}

#[tokio::test]
async fn covers_revalidate_weak_etags_across_preview_restart_replacement_and_clear() {
    const FIRST: &str = r#"W/"42-v1""#;
    const SECOND: &str = r#"W/"42-v2""#;
    const REVALIDATE: &str = "public, max-age=0";
    let jpeg = |level: u8| {
        let mut encoded = std::io::Cursor::new(Vec::new());
        image::RgbImage::from_pixel(1200, 96, image::Rgb([level; 3]))
            .write_to(&mut encoded, image::ImageFormat::Jpeg)
            .unwrap();
        Bytes::from(encoded.into_inner())
    };
    let first = jpeg(32);
    let second = jpeg(224);
    let redirected = first.clone();
    let behavior = Arc::new(AtomicUsize::new(0));
    let response_mode = behavior.clone();
    let version = Arc::new(Mutex::new(Some((FIRST, REVALIDATE, first.clone()))));
    let server = version.clone();
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/version" => Json("1.0").into_response(),
        path if path.starts_with("/api/works") => {
            Json(json!({"works":[{"id":42,"title":"测试"}]})).into_response()
        }
        "/api/cover/42" if response_mode.load(Ordering::Relaxed) == 1 => {
            (StatusCode::NOT_MODIFIED, [(header::ETAG, FIRST)]).into_response()
        }
        "/api/cover/42" if response_mode.load(Ordering::Relaxed) == 2 => {
            (StatusCode::FOUND, [(header::LOCATION, "/other.jpg")]).into_response()
        }
        "/other.jpg" => (
            [
                (header::ETAG, FIRST),
                (header::CACHE_CONTROL, REVALIDATE),
                (header::CONTENT_TYPE, "image/jpeg"),
            ],
            redirected.clone(),
        )
            .into_response(),
        "/api/cover/42" => {
            let Some((etag, policy, bytes)) = server.lock().unwrap().clone() else {
                return StatusCode::BAD_GATEWAY.into_response();
            };
            let headers = [(header::ETAG, etag), (header::CACHE_CONTROL, policy)];
            if req.if_none_match == etag {
                (StatusCode::NOT_MODIFIED, headers).into_response()
            } else {
                (headers, [(header::CONTENT_TYPE, "image/jpeg")], bytes).into_response()
            }
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let root = core
        .dispatch("kikoeru:connect", json!({"serverUrl":site.base}))
        .await
        .unwrap();
    let paths = async |core: &Arc<Core>| {
        let list = core
            .dispatch("kikoeru:listWorks", json!({"rootId":root["root"]["id"]}))
            .await
            .unwrap();
        let url = list["items"][0]["coverPath"].as_str().unwrap();
        (
            url.to_owned(),
            format!("{}/preview.jpg", url.rsplit_once('/').unwrap().0),
        )
    };
    let get = async |core: &Core, url: &str, validator: &str| {
        let start = site.calls().len();
        let reply = core.http.get(url).send().await.unwrap();
        assert_eq!(reply.status(), StatusCode::OK);
        let body = reply.bytes().await.unwrap();
        let calls = site.calls();
        let tags: Vec<_> = calls[start..]
            .iter()
            .filter(|c| c.path == "/api/cover/42")
            .map(|c| c.if_none_match.as_str())
            .collect();
        assert_eq!(tags, [validator]);
        body
    };

    // A preview can populate the cache, but a 304 must return the full source
    // for the detail view and must never make max-age=0 fresh on its own.
    let (url, preview) = paths(&core).await;
    let small = get(&core, &preview, "").await;
    assert_eq!(image::load_from_memory(&small).unwrap().width(), 600);
    assert_eq!(get(&core, &url, FIRST).await, first);
    assert_eq!(get(&core, &preview, FIRST).await, small);
    drop(core);

    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let (original, preview) = paths(&core).await;
    assert_ne!(url, original);
    assert_eq!(get(&core, &original, FIRST).await, first);
    *version.lock().unwrap() = Some((SECOND, REVALIDATE, second.clone()));
    assert_eq!(get(&core, &original, FIRST).await, second);
    let updated = get(&core, &preview, SECOND).await;
    assert_ne!(small, updated);
    assert_eq!(image::load_from_memory(&updated).unwrap().width(), 600);
    assert_eq!(get(&core, &original, SECOND).await, second);

    // A no-store replacement invalidates the prior validator as well.
    *version.lock().unwrap() = Some((FIRST, "no-store", first.clone()));
    assert_eq!(get(&core, &original, SECOND).await, first);
    assert_eq!(get(&core, &preview, "").await, small);
    *version.lock().unwrap() = Some((SECOND, REVALIDATE, second.clone()));
    assert_eq!(get(&core, &original, "").await, second);
    assert_eq!(get(&core, &preview, SECOND).await, updated);
    core.dispatch("mediaCache:clear", Value::Null)
        .await
        .unwrap();
    assert_eq!(get(&core, &original, "").await, second);
    *version.lock().unwrap() = None;
    assert_eq!(
        core.http.get(&preview).send().await.unwrap().status(),
        StatusCode::BAD_GATEWAY
    );
    // A conflicting 304 must not display the previous version. Redirects
    // receive no validator and must not populate an unusable conditional row.
    behavior.store(1, Ordering::Relaxed);
    assert_eq!(
        core.http.get(&original).send().await.unwrap().status(),
        StatusCode::BAD_GATEWAY
    );
    behavior.store(2, Ordering::Relaxed);
    assert_eq!(get(&core, &original, SECOND).await, first);
    assert_eq!(site.calls().last().unwrap().if_none_match, "");
    let db = Connection::open(temp.path().join("voice-comic-covers.sqlite")).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM cover_validators", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn gallery_attachments_share_originals_across_previews_and_playback_restore() {
    const JPG: &str = "/api/media/stream/42?signature=a";
    const PNG: &str = "/api/media/stream/42?signature=b";
    const PRIVATE: &str = "/other/42";
    const TAG: &str = r#"W/"image-2""#;
    let encode = |format| {
        let mut buffer = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(1200, 72)
            .write_to(&mut buffer, format)
            .unwrap();
        Bytes::from(buffer.into_inner())
    };
    let original = encode(image::ImageFormat::Jpeg);
    let second = encode(image::ImageFormat::Png);
    let jpg = original.clone();
    let png = second.clone();
    let site = Site::new(move |req| match req.path.as_str() {
        "/api/health" => "OK".into_response(),
        "/api/version" => Json("1.0").into_response(),
        path if path.starts_with("/api/works") => {
            Json(json!({"works":[{"id":42, "title":"测试"}]})).into_response()
        }
        "/api/tracks/42" => Json(json!([
            {"type":"image","title":"one.jpg","hash":"1","mediaStreamUrl":JPG},
            {"type":"image","title":"two.png","hash":"2","mediaStreamUrl":PNG},
            {"type":"image","title":"three.jpg","hash":"3","mediaDownloadUrl":PRIVATE},
            {"type":"audio","title":"track.mp3","hash":"4","mediaStreamUrl":"/api/audio/4"},
            {"type":"image","title":"four.svg","hash":"5","mediaStreamUrl":"/api/media/svg"}
        ]))
        .into_response(),
        JPG if !req.range.is_empty() => StatusCode::PARTIAL_CONTENT.into_response(),
        JPG => ([(header::CONTENT_TYPE, "image/jpeg")], jpg.clone()).into_response(),
        "/api/media/svg" => ([(header::CONTENT_TYPE, "image/svg+xml")], "<svg/>").into_response(),
        PNG if req.if_none_match == TAG => {
            (StatusCode::NOT_MODIFIED, [(header::ETAG, TAG)]).into_response()
        }
        PNG => (
            [
                (header::CONTENT_TYPE, "image/png"),
                (header::CACHE_CONTROL, "max-age=0"),
                (header::ETAG, TAG),
            ],
            png.clone(),
        )
            .into_response(),
        PRIVATE => (
            [
                (header::CONTENT_TYPE, "image/jpeg"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            jpg.clone(),
        )
            .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let requests = |path: &str| {
        site.calls()
            .into_iter()
            .filter(|call| call.path == path)
            .map(|call| call.if_none_match)
            .collect::<Vec<_>>()
    };
    let temp = tempdir().unwrap();
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let connected = core
        .dispatch("kikoeru:connect", json!({"serverUrl":site.base}))
        .await
        .unwrap();
    let root = &connected["root"]["id"];
    let list = core
        .dispatch("kikoeru:listWorks", json!({"rootId":root}))
        .await
        .unwrap();
    let mut work = list["items"][0].clone();
    let tracks = core
        .dispatch("kikoeru:getTracks", json!({"rootId":root, "workId":42}))
        .await
        .unwrap();
    for (k, v) in tracks.as_object().unwrap() {
        work[k] = v.clone();
    }
    core.dispatch("playback:rememberWork", json!({"rootId":root,"work":work}))
        .await
        .unwrap();
    let url = |files: &Value, i: usize| files["mediaFiles"][i]["url"].as_str().unwrap().to_owned();
    let preview = |url: &str| format!("{}/preview.jpg", url.rsplit_once('/').unwrap().0);
    let get = async |core: &Core, url: &str| {
        core.http
            .get(url)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .bytes()
            .await
            .unwrap()
    };
    // A server URL or an audio capability is not a renderer image handle.
    let audio = core
        .dispatch(
            "mediaCache:resolve",
            json!({
                "url":url(&tracks,3), "workId":work["id"]
            }),
        )
        .await
        .unwrap();
    let audio = audio.as_str().unwrap();
    assert!(core
        .read_work_image(&format!("{}{JPG}", site.base))
        .await
        .is_err());
    assert!(core.read_work_image(audio).await.is_err());
    assert!(core.read_work_image(&preview(audio)).await.is_err());
    assert!(requests("/api/audio/4").is_empty() && requests(JPG).is_empty());
    let unsupported = url(&tracks, 4);
    assert!(core.read_work_image(&unsupported).await.is_err());
    assert_eq!(get(&core, &unsupported).await, "<svg/>");

    let first = url(&tracks, 0);
    let thumb = preview(&first);
    let (small, full) = tokio::join!(get(&core, &thumb), get(&core, &first));
    assert_eq!(image::load_from_memory(&small).unwrap().width(), 600);
    assert_eq!(full, original);
    assert_eq!(core.read_work_image(&first).await.unwrap(), original);
    assert_eq!(requests(JPG), [""]);
    assert_eq!(get(&core, &preview(&url(&tracks, 1))).await, second);
    assert_eq!(requests(PNG), [""]);
    let private = url(&tracks, 2);
    assert_eq!(get(&core, &private).await, original);
    assert_eq!(get(&core, &preview(&private)).await, small);
    assert_eq!(requests(PRIVATE), ["", ""]);
    drop(core);

    // The WebView port and envelope change, but the exact signed URL survives.
    let core = Core::open(temp.path().into()).unwrap();
    core.start_media().await.unwrap();
    let restored = core
        .dispatch("library:workFiles", work["id"].clone())
        .await
        .unwrap();
    let fresh = url(&restored, 0);
    assert_ne!(fresh, first);
    assert_eq!(get(&core, &fresh).await, original);
    assert_eq!(get(&core, &preview(&fresh)).await, small);
    assert_eq!(requests(JPG), [""]);
    assert_eq!(
        core.read_work_image(&url(&restored, 1)).await.unwrap(),
        second
    );
    assert_eq!(requests(PNG), ["", TAG]);
    assert_eq!(
        core.http
            .get(&fresh)
            .header(header::RANGE, "bytes=0-1")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::PARTIAL_CONTENT
    );
    core.dispatch("mediaCache:clear", Value::Null)
        .await
        .unwrap();
    assert_eq!(get(&core, &preview(&fresh)).await, small);
    assert_eq!(get(&core, &fresh).await, original);
    assert_eq!(requests(JPG), ["", "", ""]);
    database(&core)
        .unwrap()
        .execute("UPDATE library_roots SET status='removed'", [])
        .unwrap();
    assert!(core.read_work_image(&fresh).await.is_err());
    for denied in [&fresh, &preview(&fresh)] {
        assert_eq!(
            core.http.get(denied).send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
    }
    assert_eq!(requests(JPG).len(), 3);
}

#[tokio::test]
async fn dual_routes_prioritize_lan_use_independent_logins_and_keep_one_canonical_grant() {
    let online = Arc::new(AtomicBool::new(true));
    let up = online.clone();
    let portal = Arc::new(AtomicBool::new(false));
    let intercepted = portal.clone();
    let origin = Arc::new(Mutex::new(String::new()));
    let absolute = origin.clone();
    let lan = Site::new(move |r| {
        if !up.load(Ordering::Relaxed) {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        match r.path.as_str() {
            "/lan/api/health" if intercepted.load(Ordering::Relaxed) => {
                axum::response::Html("<html>OK</html>").into_response()
            }
            "/lan/api/health" => axum::response::Html("OK").into_response(),
            "/lan/api/version" => StatusCode::UNAUTHORIZED.into_response(),
            "/lan/api/auth/me" => Json(json!({"token":"lan-only"})).into_response(),
            "/lan/api/tracks/42" => Json(json!([
                {"type":"audio","hash":"a","title":"a.mp3",
                 "mediaStreamUrl":format!("{}/lan/api/media/a?x=%2F", absolute.lock().unwrap())},
                {"type":"text","hash":"s","title":"a.lrc","mediaDownloadUrl":"/api/media/lrc"}
            ]))
            .into_response(),
            "/lan/api/media/lrc" => "[00:00.01]内网字幕".into_response(),
            "/lan/api/cover/42" => "cover".into_response(),
            _ => Json(json!({"works":[{"id":42}]})).into_response(),
        }
    })
    .await;
    *origin.lock().unwrap() = lan.base.clone();
    let wan = Site::new(|r| match r.path.as_str() {
        "/proxy/api/health" => "ok".into_response(),
        "/proxy/api/version" => Json(json!({"version":"test"})).into_response(),
        "/proxy/api/auth/me" => Json(json!({"token":"wan-only"})).into_response(),
        "/proxy/api/media/a?x=%2F" => (
            StatusCode::PARTIAL_CONTENT,
            [
                (header::CONTENT_TYPE, "audio/mpeg"),
                (header::CONTENT_RANGE, "bytes 0-7/8"),
            ],
            "abcdefgh",
        )
            .into_response(),
        _ => Json(json!({"works":[{"id":42}]})).into_response(),
    })
    .await;
    let temp = tempdir().unwrap();
    let mut core = Core::open(temp.path().into()).unwrap();
    // A tailnet IP is permitted over HTTP but ranked behind the LAN. Route
    // its requests to the loopback fixture without contacting a real VPN.
    let fixture = wan.base.clone();
    Arc::get_mut(&mut core).unwrap().http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .proxy(reqwest::Proxy::custom(move |url| {
            (url.host_str() == Some("100.64.0.1")).then(|| fixture.clone())
        }))
        .build()
        .unwrap();
    core.start_media().await.unwrap();
    let primary = "http://100.64.0.1/proxy";
    let other = format!("{}/lan", lan.base);
    let root = core
        .dispatch(
            "kikoeru:connect",
            json!({
                "serverUrl":primary, "username":"reader","password":"remote-password"
            }),
        )
        .await
        .unwrap()["root"]["id"]
        .clone();
    let bind = |url: &str, username: &str| {
        core.dispatch(
            "routes:save",
            json!({
                "service":"kikoeru", "primary":primary, "alternate":url, "mode":"auto",
                "username":username, "password":"local-password"
            }),
        )
    };
    assert!(bind(MIRRORS[0], "reader").await.is_err());
    assert!(bind(&other, "another").await.is_err());
    assert!(lan.calls().is_empty());
    let settings = bind(&other, "reader").await.unwrap();
    assert_eq!(settings["alternate"], other);
    assert!(!settings.to_string().contains("password"));
    let count = wan.calls().len();
    let spec = json!({"service":"kikoeru","primary":primary});
    let check = || core.dispatch("routes:check", spec.clone());
    let checked = check().await.unwrap();
    assert_eq!(checked["active"], other);
    assert_eq!(checked["local"], true);
    let page = || core.dispatch("kikoeru:listWorks", json!({"rootId":root}));
    let first = page().await.unwrap()["items"][0].clone();
    let tracks = core
        .dispatch("kikoeru:getTracks", json!({"rootId":root,"workId":42}))
        .await
        .unwrap();
    let url = &tracks["mediaFiles"][0]["url"];
    assert_eq!(url, &format!("{primary}/api/media/a?x=%2F"));
    assert!(
        authorize(&core, &format!("{other}/api/media/a?x=%2F"), None)
            .await
            .is_err()
    );
    let subtitle = core
        .dispatch(
            "subtitle:parse",
            json!({"path":tracks["subtitleFiles"][0]["path"]}),
        )
        .await
        .unwrap();
    assert!(subtitle.to_string().contains("内网字幕"));
    assert_eq!(
        core.http
            .get(first["coverPath"].as_str().unwrap())
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "cover"
    );
    assert_eq!(wan.calls().len(), count);
    let link = core
        .dispatch(
            "mediaCache:resolve",
            json!({"url":url,"workId":first["id"]}),
        )
        .await
        .unwrap();
    let scope = resource_scope(&core, url.as_str().unwrap(), None).unwrap();
    online.store(false, Ordering::Relaxed);
    let reply = core
        .http
        .get(link.as_str().unwrap())
        .header(header::RANGE, "bytes=1-4")
        .send()
        .await
        .unwrap();
    assert_eq!(reply.bytes().await.unwrap(), "bcde");
    assert_eq!(
        core.dispatch("routes:get", spec.clone()).await.unwrap()["active"],
        primary
    );
    let attempts = lan.calls().len();
    assert_eq!(page().await.unwrap()["items"][0]["id"], first["id"]);
    assert_eq!(lan.calls().len(), attempts);
    assert_eq!(wan.calls()[count].range, lan.calls()[attempts - 1].range);
    online.store(true, Ordering::Relaxed);
    core.network_changed();
    assert_eq!(page().await.unwrap()["items"][0]["id"], first["id"]);
    let state = core.dispatch("routes:get", spec.clone()).await.unwrap();
    assert_eq!(state["active"], other);
    assert_eq!(state["local"], true);
    assert_eq!(
        resource_scope(&core, url.as_str().unwrap(), None).unwrap(),
        scope
    );
    assert!(lan
        .calls()
        .iter()
        .all(|call| !call.token.contains("wan-only")
            && !call.body.to_string().contains("remote-password")));
    assert!(wan
        .calls()
        .iter()
        .all(|call| !call.token.contains("lan-only")
            && !call.body.to_string().contains("local-password")));
    assert_eq!(wan.calls()[count].token, "Bearer wan-only");
    assert_eq!(lan.calls().last().unwrap().token, "Bearer lan-only");

    // A real HTML page on another Wi-Fi must never receive a saved login.
    portal.store(true, Ordering::Relaxed);
    let before = lan.calls().len();
    assert_eq!(check().await.unwrap()["active"], primary);
    let calls = lan.calls();
    assert_eq!(calls.len(), before + 1);
    assert_eq!(calls[before].path, "/lan/api/health");
    assert!(calls[before].token.is_empty());
    portal.store(false, Ordering::Relaxed);
    assert_eq!(check().await.unwrap()["active"], other);
}

mod connections;
mod display_cache;
mod image_payload;
mod offline;
