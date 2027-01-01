use super::*;
use crate::kikoeru::tests::Site;
use axum::{
    http::{Method, StatusCode},
    response::{IntoResponse, Redirect},
    Json,
};

fn add(core: &Core, base: &str) -> u64 {
    let db = database(core).unwrap();
    library::upsert_remote(&db, base, "Kikoeru", is_asmr(base)).unwrap()["id"]
        .as_u64()
        .unwrap()
}

#[tokio::test]
async fn authenticated_sync_uses_mount_and_does_not_replay_writes() {
    let site = Site::new(|req| match req.path.as_str() {
        "/mount/api/health" => "OK".into_response(),
        "/mount/api/auth/me" if req.method == Method::POST => {
            Json(json!({"token":"test-access"})).into_response()
        }
        _ if req.token != "Bearer test-access" => StatusCode::UNAUTHORIZED.into_response(),
        "/mount/api/works?page=1&pageSize=1" => Json(json!({"works":[]})).into_response(),
        "/mount/api/config/admin" => Json(json!({"config":{
            "rootFolders":[
                {"name":"本地","type":"local","path":"private-path"},
                {"name":"旧库"},
                {"name":"忽略","type":"openlist","password":"private"},
                {"name":"未知","type":"other"},
                {"name":" ","type":"local"},
                {"name":"a,b","type":"local"}
            ],"enableFileWatcher":true
        }}))
        .into_response(),
        "/mount/api/syncer/task" => {
            Json(json!({"success":true,"info":[{"id":"job"}]})).into_response()
        }
        "/mount/api/syncer/task/stop?id=job" | "/mount/api/syncer/task/restart?id=job"
            if req.method == Method::POST =>
        {
            Json(json!({"success":true})).into_response()
        }
        "/mount/api/syncer" if req.method == Method::POST && req.body["code"] == "RJ000042" => {
            Json(json!({"success":true})).into_response()
        }
        "/mount/api/syncer" => StatusCode::UNAUTHORIZED.into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let folder = tempfile::tempdir().unwrap();
    let core = Core::open(folder.path().into()).unwrap();
    let base = format!("{}/mount", site.base);
    let login = core
        .dispatch(
            "kikoeru:connect",
            json!({
                "serverUrl":base,"username":"admin","password":"example"
            }),
        )
        .await
        .unwrap();
    let id = login["root"]["id"].as_u64().unwrap();
    let client = connect(&core, id).await.unwrap();
    assert_eq!(client.base(), base);
    assert_eq!(
        client.targets().await.unwrap(),
        (vec!["本地".to_owned(), "旧库".to_owned()], true)
    );
    assert_eq!(client.tasks().await.unwrap(), vec![json!({"id":"job"})]);
    assert!(client.scan("本地").await.unwrap_err().contains("自动入库"));
    assert!(client.scan("忽略").await.is_err());
    client.submit(&json!({"code":"RJ000042"})).await.unwrap();
    client.control("job", false).await.unwrap();
    client.control("job", true).await.unwrap();
    assert!(client.control("job&other", false).await.is_err());
    assert_eq!(
        client
            .submit(&json!({"code":"RJ000043"}))
            .await
            .unwrap_err(),
        ACCESS
    );
    let calls = site.calls();
    assert_eq!(
        calls
            .iter()
            .filter(|c| c.path == "/mount/api/syncer")
            .count(),
        2
    );
    assert_eq!(
        calls
            .iter()
            .filter(|c| c.path == "/mount/api/auth/me")
            .count(),
        1
    );
    assert!(!calls.iter().any(|c| c.path.contains("socket.io")));
}

#[tokio::test]
async fn inventory_fallback_preserves_identity_and_tracks_are_raw() {
    let site = Site::new(|req| match req.path.as_str() {
        "/api/work/42" | "/api/work/43" => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        "/api/search/RJ000042?page=1&pageSize=100" => Json(json!({
            "works":[{"id":42}],"pagination":{"currentPage":1,"totalCount":1}
        }))
        .into_response(),
        "/api/search/RJ000043?page=1&pageSize=100" => Json(json!({
            "works":[{"id":42}],"pagination":{"currentPage":1,"totalCount":1}
        }))
        .into_response(),
        "/api/tracks/42?v=2" => Json(json!([{"type":"audio","title":"01.wav"}])).into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let folder = tempfile::tempdir().unwrap();
    let core = Core::open(folder.path().into()).unwrap();
    let id = add(&core, &site.base);
    let client = connect(&core, id).await.unwrap();
    assert!(client.contains("RJ000042").await.unwrap());
    assert!(client.contains("RJ000043").await.is_err());
    assert!(!client.contains("RJ000044").await.unwrap());
    assert_eq!(
        client.tracks("RJ000042").await.unwrap()[0]["title"],
        "01.wav"
    );
    let before = site.calls().len();
    assert!(client.contains("RJ1/2").await.is_err());
    assert!(client.tracks("RJ000042?x").await.is_err());
    let official = add(&core, MIRRORS[0]);
    assert!(connect(&core, official).await.is_err());
    add(&core, "https://other.example");
    assert!(connect(&core, id).await.is_err());
    assert!(client.submit(&json!({})).await.is_err());
    assert_eq!(site.calls().len(), before);
}

#[tokio::test]
async fn admin_endpoints_never_redirect_or_accept_unacknowledged_writes() {
    let site = Site::new(|req| match req.path.as_str() {
        "/api/config/admin" => Redirect::temporary("/api/elsewhere").into_response(),
        "/api/syncer/task" => Json(json!({"success":false,"info":[]})).into_response(),
        "/api/syncer" => Json(json!({"success":false,"error":"private-path"})).into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    })
    .await;
    let folder = tempfile::tempdir().unwrap();
    let core = Core::open(folder.path().into()).unwrap();
    let client = connect(&core, add(&core, &site.base)).await.unwrap();
    assert!(client.targets().await.is_err());
    assert!(client.tasks().await.is_err());
    assert!(client
        .submit(&json!({"title":"声".repeat(1_750_000)}))
        .await
        .unwrap_err()
        .contains("5 MB"));
    assert!(!client
        .submit(&json!({}))
        .await
        .unwrap_err()
        .contains("private-path"));
    assert_eq!(site.calls().len(), 3);
}

#[tokio::test]
async fn native_scope_survives_restarting_the_player_but_not_switching_accounts() {
    let folder = tempfile::tempdir().unwrap();
    let open = || Core::with_key_source(folder.path().into(), || Ok([42; 32])).unwrap();
    let core = open();
    let base = "https://library.example";
    let id = add(&core, base);
    let scope = connect(&core, id).await.unwrap().scope();
    drop(core);
    let core = open();
    let previous = connect(&core, id).await.unwrap();
    assert_eq!(scope, previous.scope());
    database(&core)
        .unwrap()
        .execute(
            "INSERT INTO kikoeru_accounts VALUES (?1,'other',x'01')",
            [base],
        )
        .unwrap();
    assert_ne!(scope, connect(&core, id).await.unwrap().scope());
    assert!(previous.root.check_current(&core).await.is_err());
}
