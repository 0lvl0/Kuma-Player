use crate::{kikoeru::tests::Site, Core};
use axum::{
    http::{Method, StatusCode},
    response::IntoResponse,
    Json,
};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

const CODE: &str = "RJ000042";
const DELETE: &str = "kikoeru:deleteWork";

#[derive(Default)]
struct Server {
    remote: bool,
    moved: bool,
    busy: bool,
    deleted: bool,
    unacknowledged: bool,
}

struct Fixture {
    site: Site,
    state: Arc<Mutex<Server>>,
    core: Arc<Core>,
    root: u64,
    _dir: tempfile::TempDir,
}

impl Fixture {
    async fn new() -> Self {
        let state = Arc::new(Mutex::new(Server::default()));
        let server = state.clone();
        let site = Site::new(move |req| {
            let mut s = server.lock().unwrap();
            let dir = if s.moved { "moved/RJ000042" } else { CODE };
            let path = if s.remote { "https://remote.example/music" } else { "D:/Voice" };
            let folder = json!({
                "name":"Kuma", "path":path, "writable":!s.remote,
                "type":if s.remote { "openlist" } else { "local" }
            });
            let result = match (req.method.as_str(), req.path.as_str()) {
                ("GET", "/mount/api/health") => return "OK".into_response(),
                ("POST", "/mount/api/auth/me") => json!({"token":"test-access"}),
                _ if req.token != "Bearer test-access" => return StatusCode::UNAUTHORIZED.into_response(),
                ("GET", "/mount/api/works?page=1&pageSize=1") => json!({"works":[]}),
                ("GET", "/mount/api/config/admin") => json!({"config":{
                    "rootFolders":[folder],"enableFileWatcher":false,"private":"do-not-export"
                }}),
                ("GET", "/mount/api/syncer/task") => json!({"success":true,"info":[
                    {"id":"task","code":CODE,"rootFolderName":"Kuma","finished":!s.busy,
                     "stop":false,"error":false}
                ]}),
                ("GET", "/mount/api/work/42") if !s.deleted => json!({
                    "id":42,"source_id":CODE,"title":"试听","root_folder":"Kuma","dir":dir
                }),
                ("GET", "/mount/api/work/42/fileinfo") if !s.deleted => json!({
                    "rootFolder":folder,"dir":dir,"fullPath":format!("{path}/{dir}"),"writable":!s.remote
                }),
                ("DELETE", "/mount/api/work/42?deleteFiles=false" | "/mount/api/work/42?deleteFiles=true") => {
                    s.deleted = true;
                    if s.unacknowledged {
                        return StatusCode::BAD_GATEWAY.into_response();
                    }
                    json!({"success":true,"remoteFilesKept":false})
                }
                _ => return StatusCode::NOT_FOUND.into_response(),
            };
            Json(result).into_response()
        }).await;
        let dir = tempfile::tempdir().unwrap();
        let core = Core::with_key_source(dir.path().into(), || Ok([42; 32])).unwrap();
        let root = Self::login(&core, &site, "admin").await;
        Self {
            site,
            state,
            core,
            root,
            _dir: dir,
        }
    }

    async fn login(core: &Arc<Core>, site: &Site, username: &str) -> u64 {
        let login = core.dispatch("kikoeru:connect", json!({
            "serverUrl":format!("{}/mount",site.base), "username":username,"password":"example"
        })).await.unwrap();
        login["root"]["id"].as_u64().unwrap()
    }

    async fn prepare(&self) -> Value {
        self.core
            .dispatch(
                "kikoeru:prepareDelete",
                json!({"rootId":self.root,"workId":"42"}),
            )
            .await
            .unwrap()
    }

    async fn request(&self, files: bool) -> Value {
        let preview = self.prepare().await;
        assert_eq!(preview["workId"], CODE);
        assert_eq!(preview["rootFolderName"], "Kuma");
        assert!(!preview.to_string().contains("do-not-export"));
        let mut input = json!({"rootId":self.root,"workId":"42",
            "deleteFiles":files,"confirmationId":preview["confirmationId"]});
        if files {
            input["confirmCode"] = json!(CODE);
        }
        input
    }

    fn deletes(&self) -> Vec<String> {
        self.site
            .calls()
            .into_iter()
            .filter(|c| c.method == Method::DELETE)
            .map(|c| c.path)
            .collect()
    }
}

#[tokio::test]
async fn removing_a_record_preserves_the_directory_and_consumes_confirmation_once() {
    let f = Fixture::new().await;
    let p = f.request(false).await;
    let (a, b) = tokio::join!(
        Box::pin(f.core.dispatch(DELETE, p.clone())),
        Box::pin(f.core.dispatch(DELETE, p.clone()))
    );
    assert_ne!(a.is_ok(), b.is_ok());
    let result = a.or(b).unwrap();
    assert_eq!(result["workId"], CODE);
    assert_eq!(result["filesDeleted"], false);
    // The next scan can recreate the exact same RJ and directory immediately.
    f.state.lock().unwrap().deleted = false;
    assert!(f.core.dispatch(DELETE, p).await.is_err());
    assert_eq!(f.deletes(), ["/mount/api/work/42?deleteFiles=false"]);
}

#[tokio::test]
async fn deleting_files_needs_a_fresh_confirmation_and_the_full_matching_code() {
    let f = Fixture::new().await;
    for (key, value) in [
        ("confirmCode", Value::Null),
        ("confirmCode", json!("RJ000043")),
        ("confirmCode", json!("42")),
        ("confirmationId", json!("not-issued")),
        ("workId", json!("43")),
        ("rootId", json!(f.root + 1)),
        ("deleteFiles", json!("true")),
    ] {
        let mut p = f.request(true).await;
        p[key] = value;
        assert!(f.core.dispatch(DELETE, p).await.is_err(), "{key}");
    }
    assert!(f.deletes().is_empty());
    let p = f.request(true).await;
    let result = f.core.dispatch(DELETE, p.clone()).await.unwrap();
    assert_eq!(result["filesDeleted"], true);
    f.state.lock().unwrap().deleted = false;
    assert!(f.core.dispatch(DELETE, p).await.is_err());
    assert_eq!(f.deletes(), ["/mount/api/work/42?deleteFiles=true"]);
}

#[tokio::test]
async fn changed_directory_or_account_and_a_new_sync_block_a_pending_delete() {
    let f = Fixture::new().await;
    let p = f.request(true).await;
    f.state.lock().unwrap().moved = true;
    assert!(f.core.dispatch(DELETE, p).await.is_err());
    f.state.lock().unwrap().moved = false;
    let p = f.request(false).await;
    f.state.lock().unwrap().busy = true;
    assert!(f.core.dispatch(DELETE, p).await.is_err());
    f.state.lock().unwrap().busy = false;
    let p = f.request(true).await;
    assert_eq!(Fixture::login(&f.core, &f.site, "other").await, f.root);
    assert!(f.core.dispatch(DELETE, p).await.is_err());
    assert!(f.deletes().is_empty());
}

#[tokio::test]
async fn read_only_library_permits_only_record_removal() {
    let f = Fixture::new().await;
    f.state.lock().unwrap().remote = true;
    assert_eq!(f.prepare().await["canDeleteFiles"], false);
    assert!(f
        .core
        .dispatch(DELETE, f.request(true).await)
        .await
        .is_err());
    let result = f
        .core
        .dispatch(DELETE, f.request(false).await)
        .await
        .unwrap();
    assert_eq!(result["filesDeleted"], false);
    assert_eq!(f.deletes(), ["/mount/api/work/42?deleteFiles=false"]);
}

#[tokio::test]
async fn ambiguous_response_never_replays_a_destructive_write() {
    let f = Fixture::new().await;
    f.state.lock().unwrap().unacknowledged = true;
    let p = f.request(true).await;
    assert!(f.core.dispatch(DELETE, p.clone()).await.is_err());
    f.state.lock().unwrap().deleted = false;
    assert!(f.core.dispatch(DELETE, p).await.is_err());
    assert_eq!(f.deletes(), ["/mount/api/work/42?deleteFiles=true"]);
}
