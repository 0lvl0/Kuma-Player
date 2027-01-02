//! Exercise a Number178-style sync endpoint over loopback. No media is fetched.
use super::super::{source::Selection, Target};
use crate::{kikoeru::native::connect, library, Core};
use axum::{
    body::Bytes,
    http::{Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    Json, Router,
};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tokio::time::{sleep, timeout, Duration};

const HOST: &str = "https://api.asmr-200.com";
const CODE: &str = "RJ123456";
const FOLDER: &str = "VoiceWork";
const PRIVATE: &str = "fixture-private-marker";
const REMOTE_ID: &str = "7d430133-548b-4db4-a829-bc1bd19837f1";

fn selection() -> Selection {
    Selection {
        title: "试听".into(),
        tree: json!([{"type":"folder","title":"音轨","children":[
            {"type":"audio","title":"01.wav","mediaDownloadUrl":format!("{HOST}/1?sig={PRIVATE}")},
            {"type":"audio","title":"02.wav","mediaDownloadUrl":format!("{HOST}/2?sig={PRIVATE}")}
        ]}]),
        paths: vec!["音轨/01.wav".into(), "音轨/02.wav".into()],
        bytes: 256,
    }
}

#[derive(Default, PartialEq)]
enum Transfer {
    Running,
    Stopped,
    Failed,
    #[default]
    Finished,
}

#[derive(Default)]
struct Server {
    posts: Vec<Value>,
    history: Vec<Value>,
    remote_id: Option<String>,
    controls: Vec<String>,
    manual_scan: bool,
    scans: usize,
    lost: bool,
    lost_reply: bool,
    hidden_polls: usize,
    transfer: Transfer,
    preexisting: bool,
    tracks_read: usize,
    complete_tracks: bool,
    attachments: Vec<Value>,
    progress: String,
    unexpected: Vec<String>,
}

impl Server {
    fn current_task(&self) -> Option<Value> {
        let id = self.remote_id.as_ref()?;
        let submission = self.posts.last()?;
        Some(json!({
            "id":id,"code":submission["code"],
            "rootFolderName":submission["rootFolderName"],"host":submission["host"],
            "treeTracks":submission["treeTracks"],"finished":self.transfer != Transfer::Running,
            "stop":self.transfer == Transfer::Stopped,"error":self.transfer == Transfer::Failed,
            "status":format!("{PRIVATE}{}", self.progress)
        }))
    }

    // Deleting a catalog entry does not remove its finished syncer record.
    fn remove_work(&mut self) {
        let task = self.current_task().unwrap();
        assert_eq!(task["finished"], true);
        self.history.push(task);
        self.remote_id = None;
    }

    fn reply(&mut self, method: Method, uri: Uri, body: Bytes) -> Response {
        let data = match (method.as_str(), uri.path()) {
            ("GET", "/api/health") => return "OK".into_response(),
            ("GET", "/api/config/admin") => json!({"config":{
                "rootFolders":[{"name":FOLDER,"type":"local","path":"/works"}],
                "enableFileWatcher":!self.manual_scan
            }}),
            ("GET", "/socket.io/") if self.manual_scan => {
                let mut reply = String::new();
                for packet in [r#"0{"sid":"local"}"#, "40", r#"42["success",{}]"#] {
                    reply.push_str(&format!("{}:{packet}", packet.len()));
                }
                return reply.into_response();
            }
            ("POST", "/socket.io/") if self.manual_scan => {
                let text = std::str::from_utf8(&body).unwrap();
                if text != "1:1" {
                    let event = text.split_once(":42").unwrap().1;
                    assert_eq!(
                        serde_json::from_str::<Value>(event).unwrap(),
                        json!(["PERFORM_SCAN",{"rootFolders":[FOLDER]}])
                    );
                    self.scans += 1;
                }
                return "ok".into_response();
            }
            ("GET", "/api/syncer/task") => {
                let mut tasks = vec![json!({
                    "id":"95554f3e-fa5b-40cf-b749-986d83105769","code":"RJ223344",
                    "rootFolderName":FOLDER,"host":HOST,"treeTracks":selection().tree,
                    "finished":true,"stop":false,"error":false,"status":PRIVATE
                })];
                tasks.extend(self.history.iter().cloned());
                if !self.lost {
                    tasks.extend(self.current_task());
                } else if self.remote_id.is_some() {
                    self.hidden_polls += 1;
                }
                json!({"success":true,"info":tasks})
            }
            ("POST", "/api/syncer") => {
                self.remote_id = Some(if self.posts.is_empty() {
                    REMOTE_ID.into()
                } else {
                    uuid::Uuid::new_v4().to_string()
                });
                self.posts.push(serde_json::from_slice(&body).unwrap());
                if self.lost_reply {
                    return StatusCode::BAD_GATEWAY.into_response();
                }
                // The server accepts a task without returning its id.
                json!({"success":true})
            }
            ("POST", "/api/syncer/task/stop" | "/api/syncer/task/restart") => {
                self.controls.push(uri.to_string());
                self.transfer = if uri.path().ends_with("/stop") {
                    Transfer::Stopped
                } else {
                    Transfer::Finished
                };
                json!({"success":true})
            }
            ("GET", "/api/work/123456") => {
                if !self.preexisting
                    && (self.remote_id.is_none()
                        || self.transfer != Transfer::Finished
                        || self.manual_scan && self.scans == 0)
                {
                    return StatusCode::NOT_FOUND.into_response();
                }
                json!({"id":123456,"title":"试听","source_id":CODE,"root_folder":FOLDER})
            }
            ("GET", "/api/tracks/123456") => {
                self.tracks_read += 1;
                let mut tracks = selection().tree;
                if !self.complete_tracks {
                    tracks[0]["children"].as_array_mut().unwrap().pop();
                }
                tracks
                    .as_array_mut()
                    .unwrap()
                    .extend(self.attachments.clone());
                tracks
            }
            _ => {
                // In particular, watcher mode must not trigger a concurrent scan.
                self.unexpected.push(format!("{method} {}", uri.path()));
                return StatusCode::NOT_FOUND.into_response();
            }
        };
        Json(data).into_response()
    }
}

struct Fixture {
    state: Arc<Mutex<Server>>,
    task: tokio::task::JoinHandle<()>,
    core: Arc<Core>,
    target: Target,
    dir: tempfile::TempDir,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Fixture {
    async fn new() -> Self {
        let state = Arc::new(Mutex::new(Server::default()));
        let server = state.clone();
        let router = Router::new().fallback(move |method: Method, uri: Uri, body: Bytes| {
            let server = server.clone();
            async move { server.lock().unwrap().reply(method, uri, body) }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let core = open(&dir);
        let root = library::upsert_remote(&core.db.lock().unwrap(), &base, "local", false).unwrap();
        let root_id = root["id"].as_u64().unwrap();
        core.dispatch(
            "nasDownload:configure",
            json!({
                "mode":"native","kikoeruRootId":root_id,"rootFolderName":FOLDER
            }),
        )
        .await
        .unwrap();
        let target = Target {
            root_id,
            base,
            folder: FOLDER.into(),
            watcher: true,
            scope: connect(&core, root_id).await.unwrap().scope(),
        };
        Self {
            state,
            task,
            core,
            target,
            dir,
        }
    }

    async fn submit(&self) -> Result<Value, String> {
        let source = json!({"workId":CODE,"sourceUrl":HOST});
        super::submit(&self.core, &self.target, &source, selection()).await
    }

    async fn jobs(&self) -> Value {
        super::dispatch(&self.core, &self.target, "jobs", &Value::Null)
            .await
            .unwrap()
    }

    async fn delete(&self) -> Result<(), String> {
        let _guard = self.core.services.native_jobs.change.lock().await;
        let target = &self.target;
        let folders = std::slice::from_ref(&target.folder);
        super::ensure_delete_idle(&self.core, target.root_id, &target.scope, folders, CODE).await?;
        self.state.lock().unwrap().remove_work();
        super::clear_deleted_receipts(&self.core, target.root_id, &target.scope, folders, CODE)
            .await
    }

    async fn assert_bound_to_current_task(&self) {
        let jobs = super::load(&self.core, &self.target, Some(CODE), None, false)
            .await
            .unwrap();
        assert_eq!(jobs.len(), 1);
        let server = self.state.lock().unwrap();
        assert!(server.remote_id.is_some());
        assert_eq!(jobs[0].remote_id, server.remote_id);
    }

    async fn wait_for(&self, state: &str) {
        timeout(Duration::from_secs(8), async {
            while self.jobs().await[0]["state"] != state {
                sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("Timed out waiting for {state}"));
    }
}

fn open(dir: &tempfile::TempDir) -> Arc<Core> {
    Core::with_key_source(dir.path().to_owned(), || Ok([42; 32])).unwrap()
}

#[tokio::test]
async fn watcher_confirms_all_audio_paths_and_keeps_only_our_task() {
    let mut fixture = Fixture::new().await;
    assert_eq!(fixture.jobs().await, json!([]));
    let submitted = fixture.submit().await.unwrap();
    assert_eq!(submitted["serverAccepted"], true);
    assert!(submitted.get("succeededFiles").is_none());
    assert!(submitted.get("failedFiles").is_none());
    assert!(!submitted.to_string().contains(PRIVATE));
    timeout(Duration::from_secs(8), async {
        while fixture.state.lock().unwrap().tracks_read == 0 {
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    let jobs = fixture.jobs().await;
    assert_eq!(jobs.as_array().unwrap().len(), 1);
    assert_eq!(jobs[0]["workId"], CODE);
    assert_ne!(jobs[0]["state"], "completed");
    assert!(!jobs.to_string().contains(PRIVATE));
    fixture.state.lock().unwrap().complete_tracks = true;
    fixture.wait_for("completed").await;

    fixture.core = open(&fixture.dir);
    let saved = fixture.jobs().await;
    assert_eq!(saved[0]["id"], submitted["id"]);
    assert_eq!(saved[0]["state"], "completed");
    assert_eq!(saved[0]["completedFiles"], 2);
    assert_eq!(saved[0]["succeededFiles"], 2);
    assert_eq!(saved[0]["failedFiles"], 0);
    assert_eq!(saved[0]["serverAccepted"], true);
    assert!(!saved.to_string().contains(PRIVATE));
    let server = fixture.state.lock().unwrap();
    assert_eq!(server.posts.len(), 1);
    assert_eq!(server.posts[0]["overwrite"], false);
    assert_eq!(server.posts[0]["rootFolderName"], FOLDER);
    assert_eq!(server.posts[0]["treeTracks"], selection().tree);
    assert!(server.unexpected.is_empty(), "{:?}", server.unexpected);
}

#[tokio::test]
async fn unlisted_attachments_are_unverified_even_after_media_is_indexed() {
    let fixture = Fixture::new().await;
    let mut files = selection();
    for (name, kind) in [("cover.jpg", "image"), ("notes.txt", "text")] {
        files.paths.push(name.into());
        files.tree.as_array_mut().unwrap().push(json!({
            "type":kind, "title":name, "mediaDownloadUrl":format!("{HOST}/{name}?sig={PRIVATE}")
        }));
    }
    {
        let mut server = fixture.state.lock().unwrap();
        server.complete_tracks = true;
        // Duplicate entries, an unrelated file and a same-name file at the
        // wrong depth cannot take the place of the missing attachment.
        server.attachments = vec![
            json!({"type":"image","title":"cover.jpg"}),
            json!({"type":"image","title":"cover.jpg"}),
            json!({"type":"text","title":"other.txt"}),
            json!({"type":"folder","title":"extra","children":[{"type":"text","title":"notes.txt"}]}),
        ];
    }
    let source = json!({"workId":CODE,"sourceUrl":HOST});
    super::submit(&fixture.core, &fixture.target, &source, files)
        .await
        .unwrap();
    fixture.wait_for("completed").await;
    let jobs = fixture.jobs().await;
    assert_eq!(jobs[0]["totalFiles"], 4);
    assert_eq!(jobs[0]["succeededFiles"], 3);
    assert!(jobs[0].get("failedFiles").is_none());
    assert_eq!(jobs[0]["downloadedBytes"], 0);
    assert!(!jobs.to_string().contains(PRIVATE));
    assert!(!jobs.to_string().contains("cover.jpg"));
}

#[tokio::test]
async fn lost_submit_response_requires_matching_queue_entry_before_acceptance() {
    let fixture = Fixture::new().await;
    {
        let mut server = fixture.state.lock().unwrap();
        server.transfer = Transfer::Running;
        server.lost_reply = true;
        server.lost = true;
    }
    let submitted = fixture.submit().await.unwrap();
    assert_eq!(submitted["serverAccepted"], false);
    assert_eq!(submitted["state"], "preparing");
    assert_eq!(fixture.jobs().await[0]["serverAccepted"], false);
    fixture.state.lock().unwrap().lost = false;
    fixture.wait_for("downloading").await;
    let jobs = fixture.jobs().await;
    assert_eq!(jobs[0]["serverAccepted"], true);
    assert!(jobs[0]["error"].is_null());
    assert_eq!(fixture.state.lock().unwrap().posts.len(), 1);
}

#[tokio::test]
async fn progress_persists_between_files_and_retry_clears_old_result() {
    let fixture = Fixture::new().await;
    {
        let mut server = fixture.state.lock().unwrap();
        server.transfer = Transfer::Running;
        server.progress = " [3/3files] [1 MB/4 MB]".into();
    }
    let submitted = fixture.submit().await.unwrap();
    fixture.wait_for("downloading").await;
    let jobs = fixture.jobs().await;
    assert_eq!(jobs[0]["completedFiles"], 1);
    assert_eq!(jobs[0]["currentFilePercent"], 25);
    fixture.state.lock().unwrap().progress = " [3/3files] [3 MB/4 MB]".into();
    timeout(Duration::from_secs(8), async {
        while fixture.jobs().await[0]["currentFilePercent"] != 75 {
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    {
        let mut server = fixture.state.lock().unwrap();
        server.transfer = Transfer::Failed;
        server.preexisting = true;
    }
    fixture.wait_for("failed").await;
    let jobs = fixture.jobs().await;
    assert_eq!(jobs[0]["succeededFiles"], 1);
    assert!(jobs[0].get("failedFiles").is_none());
    assert!(jobs[0].get("currentFilePercent").is_none());
    assert!(jobs[0].get("resubmitRequired").is_none());
    fixture.state.lock().unwrap().complete_tracks = true;
    let resumed = super::dispatch(
        &fixture.core,
        &fixture.target,
        "retry",
        &json!({"jobId":submitted["id"]}),
    )
    .await
    .unwrap();
    assert_eq!(resumed["completedFiles"], 0);
    assert!(resumed.get("currentFilePercent").is_none());
    assert!(resumed.get("succeededFiles").is_none());
    fixture.wait_for("completed").await;
    let server = fixture.state.lock().unwrap();
    assert_eq!(server.posts.len(), 1);
    assert_eq!(
        server.controls,
        [format!("/api/syncer/task/restart?id={REMOTE_ID}")]
    );
}

#[tokio::test]
async fn startup_resumes_only_the_selected_kikoeru() {
    let fixture = Fixture::new().await;
    let core = &fixture.core;
    let state = &core.services.native_jobs;
    // Keep the monitor from retiring immediately when there are no jobs.
    let _guard = state.change.lock().await;
    let resume = |id| {
        core.dispatch(
            "nasDownload:config",
            json!({"resume":true,"kikoeruRootId":id}),
        )
    };
    resume(fixture.target.root_id + 1).await.unwrap();
    assert!(state.running.lock().unwrap().is_empty());
    resume(fixture.target.root_id).await.unwrap();
    assert!(state
        .running
        .lock()
        .unwrap()
        .contains_key(&super::key(&fixture.target)));
}

#[tokio::test]
async fn default_mode_forgets_the_target_but_keeps_native_job_receipts() {
    let fixture = Fixture::new().await;
    fixture.state.lock().unwrap().complete_tracks = true;
    let submitted = fixture.submit().await.unwrap();
    fixture.wait_for("completed").await;
    let config = fixture
        .core
        .dispatch("nasDownload:configure", json!({"mode":"default"}))
        .await
        .unwrap();
    assert_eq!(config, json!({"serviceUrl":"","hasToken":false}));
    fixture
        .core
        .dispatch(
            "nasDownload:configure",
            json!({"mode":"native","kikoeruRootId":fixture.target.root_id,"rootFolderName":FOLDER}),
        )
        .await
        .unwrap();
    let jobs = fixture.jobs().await;
    assert_eq!(jobs[0]["id"], submitted["id"]);
    assert_eq!(jobs[0]["state"], "completed");
    assert_eq!(fixture.state.lock().unwrap().posts.len(), 1);
}

#[tokio::test]
async fn existing_work_is_never_submitted_to_syncer() {
    let fixture = Fixture::new().await;
    fixture.state.lock().unwrap().preexisting = true;
    assert!(fixture.submit().await.is_err());
    let server = fixture.state.lock().unwrap();
    assert!(server.posts.is_empty());
    assert!(server.unexpected.is_empty(), "{:?}", server.unexpected);
}

#[tokio::test]
async fn repeated_deletion_and_redownload_bind_only_the_new_sync_task() {
    let fixture = Fixture::new().await;
    fixture.state.lock().unwrap().complete_tracks = true;
    let mut receipts = std::collections::HashSet::new();
    for round in 0..4 {
        fixture.state.lock().unwrap().transfer = Transfer::Running;
        let submitted = fixture.submit().await.unwrap();
        assert!(receipts.insert(submitted["id"].as_str().unwrap().to_owned()));
        fixture.wait_for("downloading").await;
        fixture.assert_bound_to_current_task().await;
        assert!(fixture.delete().await.is_err());
        fixture.state.lock().unwrap().transfer = Transfer::Finished;
        fixture.wait_for("completed").await;
        match round {
            0 | 1 => {
                fixture.delete().await.unwrap();
                assert_eq!(fixture.jobs().await, json!([]));
            }
            2 => {
                // Another device removed the work. This player still has its receipt.
                fixture.state.lock().unwrap().remove_work();
                assert_eq!(fixture.jobs().await[0]["state"], "completed");
            }
            _ => (),
        }
    }
    let server = fixture.state.lock().unwrap();
    assert_eq!(server.history.len(), 3);
    assert_eq!(server.posts.len(), 4);
    assert!(server.posts.iter().all(|body| body["overwrite"] == false));
    assert!(server.controls.is_empty());
    assert!(server.unexpected.is_empty(), "{:?}", server.unexpected);
}

fn other_device_task(finished: bool) -> Value {
    json!({
        "id":"4b81baec-5338-4989-a702-4f0b6aea3ea8","code":CODE,
        "rootFolderName":FOLDER,"host":HOST,"treeTracks":selection().tree,
        "finished":finished,"stop":false,"error":false,"status":PRIVATE
    })
}

#[tokio::test]
async fn deleting_receipts_is_atomic_and_scoped_to_account_library_and_code() {
    let dir = tempfile::tempdir().unwrap();
    let core = open(&dir);
    let _guard = core.services.native_jobs.change.lock().await;
    let a = Target {
        root_id: 4,
        scope: "account".into(),
        base: "http://127.0.0.1".into(),
        folder: FOLDER.into(),
        watcher: false,
    };
    let b = Target {
        folder: "B".into(),
        ..a.clone()
    };
    let folders = [a.folder.clone(), b.folder.clone()];
    let untouched = [
        Target {
            root_id: 5,
            ..a.clone()
        },
        Target {
            scope: "other".into(),
            ..a.clone()
        },
        Target {
            folder: "C".into(),
            ..a.clone()
        },
    ];
    let receipt = |code: &str, phase| {
        let mut job =
            super::Job::new(&json!({"workId":code,"sourceUrl":HOST}), &selection()).unwrap();
        job.set(phase, None);
        job
    };
    for target in &untouched {
        receipt(CODE, super::Phase::Completed)
            .save(&core, target)
            .await
            .unwrap();
    }
    receipt("RJ223344", super::Phase::Completed)
        .save(&core, &a)
        .await
        .unwrap();
    receipt(CODE, super::Phase::Completed)
        .save(&core, &a)
        .await
        .unwrap();
    let mut job = receipt(CODE, super::Phase::ScanPending);
    job.save(&core, &b).await.unwrap();
    assert!(
        super::ensure_delete_idle(&core, 4, "account", &folders, CODE)
            .await
            .is_err()
    );
    assert!(
        super::clear_deleted_receipts(&core, 4, "account", &folders, CODE)
            .await
            .is_err()
    );
    assert_eq!(
        super::load(&core, &a, Some(CODE), None, false)
            .await
            .unwrap()
            .len(),
        1
    );

    job.set(super::Phase::Failed, Some("offline"));
    job.save(&core, &b).await.unwrap();
    super::ensure_delete_idle(&core, 4, "account", &folders, CODE)
        .await
        .unwrap();
    assert_eq!(
        super::load(&core, &b, Some(CODE), None, false)
            .await
            .unwrap()
            .len(),
        1
    );
    super::clear_deleted_receipts(&core, 4, "account", &folders, "rj00123456")
        .await
        .unwrap();
    for target in [&a, &b] {
        assert!(super::load(&core, target, Some(CODE), None, false)
            .await
            .unwrap()
            .is_empty());
    }
    for target in &untouched {
        assert_eq!(
            super::load(&core, target, Some(CODE), None, false)
                .await
                .unwrap()
                .len(),
            1
        );
    }
    assert_eq!(
        super::load(&core, &a, None, None, false).await.unwrap()[0].code,
        "RJ223344"
    );
}

#[tokio::test]
async fn finished_remote_history_alone_cannot_confirm_an_unseen_new_task() {
    let fixture = Fixture::new().await;
    {
        let mut server = fixture.state.lock().unwrap();
        server.history.push(other_device_task(true));
        // Make the new task invisible for one poll even though its tracks are indexed.
        server.lost = true;
        server.complete_tracks = true;
    }
    assert_eq!(fixture.jobs().await, json!([]));
    fixture.submit().await.unwrap();
    timeout(Duration::from_secs(8), async {
        while fixture.state.lock().unwrap().hidden_polls == 0 {
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    {
        // Wait for the observation of the old task to finish before making the new one visible.
        let _guard = fixture.core.services.native_jobs.change.lock().await;
        let jobs = super::load(&fixture.core, &fixture.target, Some(CODE), None, false)
            .await
            .unwrap();
        assert_eq!(jobs.len(), 1);
        assert!(jobs[0].remote_id.is_none());
        let receipt = serde_json::to_string(&jobs[0]).unwrap();
        assert!(!receipt.contains(PRIVATE));
        assert!(!receipt.contains(other_device_task(true)["id"].as_str().unwrap()));
        assert_ne!(jobs[0].public()["state"], "completed");
        fixture.state.lock().unwrap().lost = false;
    }
    fixture.wait_for("completed").await;
    fixture.assert_bound_to_current_task().await;
    assert_eq!(fixture.state.lock().unwrap().posts.len(), 1);
}

#[tokio::test]
async fn unfinished_remote_record_blocks_new_submission_even_among_finished_entries() {
    let fixture = Fixture::new().await;
    let mut running = other_device_task(false);
    running["id"] = json!(uuid::Uuid::new_v4().to_string());
    fixture.state.lock().unwrap().history = vec![other_device_task(true), running];
    assert!(fixture.submit().await.is_err());
    assert_eq!(fixture.jobs().await, json!([]));
    let server = fixture.state.lock().unwrap();
    assert!(server.posts.is_empty());
    assert!(server.controls.is_empty());
    assert!(server.unexpected.is_empty(), "{:?}", server.unexpected);
}

#[tokio::test]
async fn concurrent_identical_submissions_share_one_receipt() {
    let fixture = Fixture::new().await;
    fixture.state.lock().unwrap().complete_tracks = true;
    let (a, b) = tokio::join!(fixture.submit(), fixture.submit());
    assert_eq!(a.unwrap()["id"], b.unwrap()["id"]);
    fixture.wait_for("completed").await;
    assert_eq!(fixture.jobs().await.as_array().unwrap().len(), 1);
    assert_eq!(fixture.state.lock().unwrap().posts.len(), 1);
}

#[tokio::test]
async fn pause_and_retry_control_the_matched_remote_task() {
    let fixture = Fixture::new().await;
    {
        let mut server = fixture.state.lock().unwrap();
        server.transfer = Transfer::Running;
        server.complete_tracks = true;
    }
    let submitted = fixture.submit().await.unwrap();
    assert_ne!(submitted["id"], REMOTE_ID);
    let input = json!({"jobId":submitted["id"]});
    fixture.wait_for("downloading").await;
    let paused = super::dispatch(&fixture.core, &fixture.target, "pause", &input)
        .await
        .unwrap();
    assert_eq!(paused["state"], "paused");
    assert_eq!(fixture.jobs().await[0]["state"], "paused");
    let resumed = super::dispatch(&fixture.core, &fixture.target, "retry", &input)
        .await
        .unwrap();
    assert_eq!(resumed["id"], submitted["id"]);
    fixture.wait_for("completed").await;
    let server = fixture.state.lock().unwrap();
    assert_eq!(server.posts.len(), 1);
    assert_eq!(
        server.controls,
        [
            format!("/api/syncer/task/stop?id={REMOTE_ID}"),
            format!("/api/syncer/task/restart?id={REMOTE_ID}"),
        ]
    );
    assert!(server.unexpected.is_empty(), "{:?}", server.unexpected);
}

#[tokio::test]
async fn live_watcher_change_sends_one_scoped_scan_and_rechecks_without_download() {
    let fixture = Fixture::new().await;
    fixture.state.lock().unwrap().manual_scan = true;
    let submitted = fixture.submit().await.unwrap();
    timeout(Duration::from_secs(8), async {
        while fixture.state.lock().unwrap().tracks_read == 0 {
            sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    // Emulate an expired scan deadline without waiting three minutes.
    {
        let _guard = fixture.core.services.native_jobs.change.lock().await;
        let mut job = super::load(&fixture.core, &fixture.target, Some(CODE), None, true)
            .await
            .unwrap()
            .pop()
            .unwrap();
        job.scanning_since = Some(0);
        job.save(&fixture.core, &fixture.target).await.unwrap();
    }
    timeout(Duration::from_secs(8), async {
        while !fixture.jobs().await[0]["retryInSeconds"].is_null() {
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    let pending = fixture.jobs().await;
    assert_eq!(pending[0]["state"], "scan_pending");
    assert_eq!(pending[0]["succeededFiles"], 1);
    assert!(pending[0].get("failedFiles").is_none());
    assert!(pending[0]["error"].is_string());
    fixture.state.lock().unwrap().complete_tracks = true;
    super::dispatch(
        &fixture.core,
        &fixture.target,
        "retry",
        &json!({"jobId":submitted["id"]}),
    )
    .await
    .unwrap();
    fixture.wait_for("completed").await;
    let server = fixture.state.lock().unwrap();
    assert_eq!(server.scans, 1);
    assert_eq!(server.posts.len(), 1);
    assert!(server.controls.is_empty());
    assert!(server.unexpected.is_empty());
}

#[tokio::test]
async fn lost_task_is_not_reposted_after_server_restart() {
    let fixture = Fixture::new().await;
    fixture.state.lock().unwrap().transfer = Transfer::Running;
    let submitted = fixture.submit().await.unwrap();
    fixture.wait_for("downloading").await;
    fixture.state.lock().unwrap().lost = true;
    fixture.wait_for("failed").await;
    assert_eq!(fixture.jobs().await[0]["resubmitRequired"], true);
    assert!(super::dispatch(
        &fixture.core,
        &fixture.target,
        "retry",
        &json!({"jobId":submitted["id"]})
    )
    .await
    .is_err());
    let server = fixture.state.lock().unwrap();
    assert_eq!(server.posts.len(), 1);
    assert!(server.controls.is_empty());
}

#[tokio::test]
async fn explicit_resubmission_checks_for_a_reappearing_task_before_posting() {
    let fixture = Fixture::new().await;
    fixture.state.lock().unwrap().transfer = Transfer::Running;
    let submitted = fixture.submit().await.unwrap();
    fixture.wait_for("downloading").await;
    fixture.state.lock().unwrap().lost = true;
    fixture.wait_for("failed").await;
    fixture.state.lock().unwrap().lost = false;
    let recovered = fixture.submit().await.unwrap();
    assert_eq!(recovered["id"], submitted["id"]);
    assert_eq!(recovered["state"], "downloading");
    assert!(recovered.get("resubmitRequired").is_none());
    assert_eq!(fixture.state.lock().unwrap().posts.len(), 1);
    fixture.state.lock().unwrap().remote_id = None;
    fixture.wait_for("failed").await;
    let replacement = fixture.submit().await.unwrap();
    assert_ne!(replacement["id"], submitted["id"]);
    fixture.wait_for("downloading").await;
    assert_eq!(fixture.state.lock().unwrap().posts.len(), 2);
}

#[tokio::test]
async fn inactive_account_cannot_access_receipts_or_controls() {
    let fixture = Fixture::new().await;
    fixture.state.lock().unwrap().transfer = Transfer::Running;
    let submitted = fixture.submit().await.unwrap();
    let mut stale = fixture.target.clone();
    stale.scope.push('-');
    assert!(super::dispatch(&fixture.core, &stale, "jobs", &Value::Null)
        .await
        .is_err());
    assert!(super::find(&fixture.core, &stale, CODE).await.is_err());
    assert!(super::dispatch(
        &fixture.core,
        &stale,
        "pause",
        &json!({"jobId":submitted["id"]})
    )
    .await
    .is_err());
    let server = fixture.state.lock().unwrap();
    assert!(server.controls.is_empty());
    assert_eq!(server.posts.len(), 1);
}

#[test]
fn only_matching_remote_task_can_be_adopted() {
    let source = json!({"workId":CODE,"sourceUrl":HOST});
    let target = Target {
        root_id: 4,
        base: "http://127.0.0.1".into(),
        scope: "fixture".into(),
        folder: FOLDER.into(),
        watcher: false,
    };
    let mut job = super::Job::new(&source, &selection()).unwrap();
    let mut task = json!({"id":REMOTE_ID,"host":HOST,"code":CODE,"rootFolderName":FOLDER,
        "treeTracks":selection().tree,"finished":true,"stop":false,"error":false});
    assert!(job.remote(std::slice::from_ref(&task), &target).is_some());
    assert!(job.remote(&[task.clone(), task.clone()], &target).is_none());
    for (key, other) in [
        ("host", json!("https://example.com")),
        ("rootFolderName", json!("Other")),
        ("id", json!("not-an-id")),
        ("treeTracks", json!([])),
    ] {
        let mut changed = task.clone();
        changed[key] = other;
        assert!(job.remote(&[changed], &target).is_none());
    }
    task["error"] = Value::Null;
    job.observe(&task);
    assert_eq!(job.public()["state"], "failed");
    assert!(!serde_json::to_string(&job).unwrap().contains(PRIVATE));
    let mut attachments = selection();
    attachments.paths = vec!["封面.jpg".into()];
    assert!(super::Job::new(&source, &attachments).is_err());
}

#[test]
fn sync_progress_counts_leaves_and_never_publishes_status_text() {
    let order = super::FileOrder::from_tree(&json!([
        {"type":"folder","children":[{},{"type":"folder","children":[]},{"type":"folder","children":[{},{}]}]},
        {},{},{}
    ]));
    assert_eq!(order.leaves, [2, 5, 6, 7, 8, 9]);
    assert_eq!(
        order.progress("a [5/9files] [31 MB/47.2 MB]"),
        Some((1, Some(65)))
    );
    assert_eq!(
        order.progress("a [5/9files] finished one file"),
        Some((2, None))
    );
    assert_eq!(
        order.progress("a [9/9files] [0 Bytes/1.4 GB]"),
        Some((5, Some(0)))
    );
    assert_eq!(
        order.progress("a [9/9files] [512 KB/1 MB]"),
        Some((5, Some(50)))
    );
    assert_eq!(
        order.progress("a [9/9files] [1 MB/1 MB]"),
        Some((5, Some(100)))
    );
    for invalid in [
        "a [3/9files] finished one file",
        "a [2/8files] finished one file",
        "a [10/9files] finished one file",
        "a [2/9files] failed",
        "a [2/9files] [0 Bytes/0 Bytes]",
        "a [2/9files] [2 MB/1 MB]",
        "a [2/9files] [-1 KB/1 MB]",
        "a [2/9files] [NaN Bytes/1 MB]",
        "a [2/9files] [5 MB/10 MB] failed",
    ] {
        assert_eq!(order.progress(invalid), None);
    }
    let job = super::Job::new(&json!({"workId":CODE,"sourceUrl":HOST}), &selection()).unwrap();
    let mut legacy = serde_json::to_value(job).unwrap();
    legacy
        .as_object_mut()
        .unwrap()
        .retain(|k, _| !matches!(k.as_str(), "order" | "processed" | "acknowledged"));
    let mut job: super::Job = serde_json::from_value(legacy).unwrap();
    assert_eq!(job.public()["serverAccepted"], false);
    let mut task = json!({"id":REMOTE_ID, "treeTracks":selection().tree,
        "finished":false,"stop":false,"error":false});
    for (status, done, percent) in [
        ("01 [2/3files] [1 MB/2 MB]", 0, Some(50)),
        ("01 [2/3files] finished one file", 1, None),
        ("02 [3/3files] [31 MB/47.2 MB]", 1, Some(65)),
        ("stale [2/3files] [1 MB/2 MB]", 1, Some(65)),
        ("stale [3/3files] [1 MB/47.2 MB]", 1, Some(65)),
        ("02 [3/3files] finished one file", 2, None),
    ] {
        task["status"] = json!(format!("{PRIVATE}{status}"));
        job.observe(&task);
        let public = job.public();
        assert_eq!(public["state"], "downloading");
        assert_eq!(public["completedFiles"], done);
        assert_eq!(public["serverAccepted"], true);
        assert_eq!(public["currentFilePercent"], json!(percent));
        assert!(public.get("succeededFiles").is_none());
        assert!(public.get("failedFiles").is_none());
        assert_eq!(public["downloadedBytes"], 0);
        assert!(public["currentFile"].is_null());
        assert!(!public.to_string().contains(PRIVATE));
        assert!(!serde_json::to_string(&job).unwrap().contains(PRIVATE));
    }
}
