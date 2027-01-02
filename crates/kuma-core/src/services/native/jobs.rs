//! Kikoeru's syncer only keeps an in-memory queue. Keep a local receipt before
//! posting, never replay a POST on recovery, and never expose the server's
//! global task list (which includes paths, signed URLs and other users' jobs).
use super::{client, ensure_current, source::Selection, Target};
use crate::{
    kikoeru::native::{validate_submission, Client},
    services::nas::work_id,
    Core,
};
use chrono::Utc;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use uuid::Uuid;

const STORAGE: &str = "无法读写本机的 Kikoeru 下载记录。";
const MISSING: &str = "Kikoeru 已无此任务。请核对服务器目录和入库状态，未自动重新下载。";
const SCAN_WAIT: i64 = 180;

#[derive(Default)]
pub(crate) struct State {
    // Serialize submissions, controls and scan decisions. Plain UI reads do
    // not wait for the network, and a single monitor serves every open view.
    pub(crate) change: tokio::sync::Mutex<()>,
    // Each value is the current retry delay on transient network failure.
    running: Mutex<HashMap<String, u64>>,
}

pub(crate) fn init(db: &Connection) -> Result<(), String> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS kikoeru_download_jobs (
           scope TEXT NOT NULL, code TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
           active INTEGER NOT NULL, receipt TEXT NOT NULL,
           PRIMARY KEY (scope, code)
         );",
    )
    .map_err(|_| STORAGE.to_owned())
}

fn digest(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn key(target: &Target) -> String {
    folder_key(target.root_id, &target.scope, &target.folder)
}

fn folder_key(root_id: u64, scope: &str, folder: &str) -> String {
    digest(json!([root_id, scope, folder]).to_string())
}

// The caller holds State::change across the check, server deletion and cleanup.
// Never remove a receipt if the remote deletion failed or its outcome is unknown.
pub(crate) async fn ensure_delete_idle(
    core: &Arc<Core>,
    root_id: u64,
    scope: &str,
    folders: &[String],
    code: &str,
) -> Result<(), String> {
    deletion_receipts(core, root_id, scope, folders, code, false).await
}

pub(crate) async fn clear_deleted_receipts(
    core: &Arc<Core>,
    root_id: u64,
    scope: &str,
    folders: &[String],
    code: &str,
) -> Result<(), String> {
    deletion_receipts(core, root_id, scope, folders, code, true).await
}

async fn deletion_receipts(
    core: &Arc<Core>,
    root_id: u64,
    scope: &str,
    folders: &[String],
    code: &str,
    clear: bool,
) -> Result<(), String> {
    let code = work_id(&json!(code))?;
    let keys: Vec<_> = folders
        .iter()
        .map(|f| folder_key(root_id, scope, f))
        .collect();
    core.blocking(move |core| {
        let mut db = core.db.lock().map_err(|_| STORAGE)?;
        let tx = db.transaction().map_err(|_| STORAGE)?;
        for key in keys {
            let active: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM kikoeru_download_jobs
                 WHERE scope=?1 AND code=?2 AND active=1)",
                    params![key, code],
                    |row| row.get(0),
                )
                .map_err(|_| STORAGE)?;
            if active {
                return Err("此作品正在下载或等待入库，请在任务结束后再删除。".into());
            }
            if clear {
                tx.execute(
                    "DELETE FROM kikoeru_download_jobs WHERE scope=?1 AND code=?2 AND active=0",
                    params![key, code],
                )
                .map_err(|_| STORAGE)?;
            }
        }
        tx.commit().map_err(|_| STORAGE.to_owned())
    })
    .await
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Preparing,
    Downloading,
    Paused,
    Failed,
    ScanPending,
    Completed,
}

#[derive(Serialize, Deserialize)]
struct Job {
    id: String,
    code: String,
    source: String,
    title: String,
    remote_id: Option<String>,
    #[serde(default)]
    acknowledged: bool,
    // Old completed tasks remain in Kikoeru's queue after the work is
    // deleted. Keep only their ID digests until this submission is bound.
    #[serde(default, skip_serializing_if = "HashSet::is_empty")]
    prior_tasks: HashSet<String>,
    // The server echoes the original tree unchanged. A digest allows matching
    // the reply after a lost response without storing any download links.
    signature: String,
    media: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    attachments: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    verified: Option<usize>,
    total_files: usize,
    #[serde(default)]
    order: FileOrder,
    #[serde(default)]
    processed: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    current_file_percent: Option<u8>,
    total_bytes: u64,
    phase: Phase,
    error: Option<String>,
    created: i64,
    updated: i64,
    scanning_since: Option<i64>,
}

// Kikoeru traverses treeTracks in preorder. Its "[2/9files]" includes folders,
// including empty folders. Store only the node numbers of actual files.
#[derive(Default, Serialize, Deserialize)]
struct FileOrder {
    nodes: u32,
    leaves: Vec<u32>,
}

impl FileOrder {
    fn from_tree(tree: &Value) -> Self {
        let mut order = Self::default();
        let mut stack: Vec<_> = tree.as_array().into_iter().flatten().rev().collect();
        while let Some(item) = stack.pop() {
            order.nodes += 1;
            if item["type"] == "folder" {
                stack.extend(item["children"].as_array().into_iter().flatten().rev());
            } else {
                order.leaves.push(order.nodes);
            }
        }
        order
    }

    fn progress(&self, status: &str) -> Option<(usize, Option<u8>)> {
        // Accept only the two numeric progress suffixes. Never retain or
        // forward the free-form prefix, skip/error messages or rounded sizes.
        static PROGRESS: LazyLock<regex::Regex> = LazyLock::new(|| {
            regex::Regex::new(concat!(
                r" \[([1-9][0-9]{0,4})/([1-9][0-9]{0,4})files\] ",
                r"(?:(finished one file)|\[([0-9]{1,16}(?:\.[0-9]{1,8})?) (Bytes|[KMGTPEZY]B)/",
                r"([0-9]{1,16}(?:\.[0-9]{1,8})?) (Bytes|[KMGTPEZY]B)\])$"
            ))
            .unwrap()
        });
        let fields = PROGRESS.captures(status)?;
        if fields[2].parse::<u32>().ok()? != self.nodes {
            return None;
        }
        let index = self.leaves.binary_search(&fields[1].parse().ok()?).ok()?;
        if fields.get(3).is_some() {
            return Some((index + 1, None));
        }
        // The syncer's human-readable sizes use binary units. Only the
        // approximate fraction is useful, not reconstructed byte counts.
        let size = |value: &str, unit: &str| {
            let power = "BKMGTPEZY".find(unit.chars().next()?)?;
            Some(value.parse::<f64>().ok()? * 1024f64.powi(power as i32))
        };
        let received = size(&fields[4], &fields[5])?;
        let total = size(&fields[6], &fields[7])?;
        if total <= 0.0 || received > total {
            return None;
        }
        Some((index, Some((received / total * 100.0).floor() as u8)))
    }
}

fn media(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ext)| {
        matches!(
            ext.to_ascii_lowercase().as_str(),
            "wav" | "mp3" | "flac" | "m4a" | "ogg" | "mp4" | "webm" | "mkv"
        )
    })
}

fn indexed_files(tree: &Value) -> HashSet<String> {
    let mut paths = HashSet::new();
    let mut stack = vec![(tree, String::new())];
    while let Some((nodes, prefix)) = stack.pop() {
        for node in nodes.as_array().into_iter().flatten() {
            let Some(title) = node["title"].as_str() else {
                continue;
            };
            if matches!(title, "" | "." | "..")
                || title.contains(['/', '\\'])
                || prefix.len() + title.len() > 16_384
            {
                continue;
            }
            let path = format!("{prefix}{title}");
            match node["type"].as_str() {
                Some("folder") => stack.push((&node["children"], format!("{path}/"))),
                Some("audio" | "video") => {
                    paths.insert(digest(&path));
                }
                Some("image" | "text" | "other") if !media(&path) => {
                    paths.insert(digest(&path));
                }
                _ => (),
            }
        }
    }
    paths
}

impl Job {
    fn new(source: &Value, selection: &Selection) -> Result<Self, String> {
        let media_paths: Vec<_> = selection
            .paths
            .iter()
            .filter(|p| media(p))
            .map(digest)
            .collect();
        if media_paths.is_empty() {
            return Err("请至少选择一个 Kikoeru 可识别的音频或视频文件。".into());
        }
        let now = Utc::now().timestamp();
        Ok(Self {
            id: Uuid::new_v4().to_string(),
            code: source["workId"]
                .as_str()
                .ok_or("缺少作品编号。")?
                .to_owned(),
            source: source["sourceUrl"]
                .as_str()
                .ok_or("缺少下载来源。")?
                .to_owned(),
            title: selection.title.clone(),
            remote_id: None,
            acknowledged: false,
            prior_tasks: HashSet::new(),
            signature: digest(selection.tree.to_string()),
            media: media_paths,
            attachments: selection
                .paths
                .iter()
                .filter(|p| !media(p))
                .map(digest)
                .collect(),
            verified: None,
            total_files: selection.paths.len(),
            order: FileOrder::from_tree(&selection.tree),
            processed: 0,
            current_file_percent: None,
            total_bytes: selection.bytes,
            phase: Phase::Preparing,
            error: None,
            created: now,
            updated: now,
            scanning_since: None,
        })
    }

    fn active(&self) -> bool {
        matches!(self.phase, Phase::Preparing | Phase::Downloading)
            || (self.phase == Phase::ScanPending && self.error.is_none())
    }

    fn public(&self) -> Value {
        let complete = self.phase == Phase::Completed && self.verified == Some(self.total_files);
        let stamp = |t| chrono::DateTime::<Utc>::from_timestamp(t, 0).map(|dt| dt.to_rfc3339());
        // Upstream progress is human-readable text and includes host paths,
        // not reliable byte counts. Only report completed totals on confirmation.
        let processed = matches!(self.phase, Phase::ScanPending | Phase::Completed);
        let mut result = json!({
            "id": self.id, "workId": self.code, "title": self.title, "sourceUrl": self.source,
            "state": self.phase, "error": self.error, "currentFile": null,
            "serverAccepted": self.acknowledged || self.remote_id.is_some(),
            "totalFiles": self.total_files, "completedFiles": if processed { self.total_files } else { self.processed },
            "totalBytes": self.total_bytes, "downloadedBytes": if complete { self.total_bytes } else { 0 },
            "destination": processed.then_some(&self.code),
            "createdAt": stamp(self.created), "updatedAt": stamp(self.updated),
            "retryInSeconds": self.active().then_some(3)
        });
        if self.requires_resubmission() {
            result["resubmitRequired"] = json!(true);
        }
        if let Some(percent) = self.current_file_percent {
            result["currentFilePercent"] = json!(percent);
        }
        // The queue lists neither individual failures nor the outcome of
        // skipped files. Never infer failures from gaps in the library index.
        if let Some(verified) = self.verified {
            result["succeededFiles"] = json!(verified);
            if verified == self.total_files {
                result["failedFiles"] = json!(0);
            }
        }
        result
    }

    fn requires_resubmission(&self) -> bool {
        self.phase == Phase::Failed && self.error.as_deref() == Some(MISSING)
    }

    fn set(&mut self, phase: Phase, error: Option<&str>) {
        if phase != Phase::Downloading {
            self.current_file_percent = None;
        }
        self.phase = phase;
        self.error = error.map(str::to_owned);
        self.updated = Utc::now().timestamp();
    }

    fn check_queue(&mut self, tasks: &[Value]) -> Result<(), String> {
        for task in tasks {
            if work_id(&task["code"]).ok().as_ref() != Some(&self.code) {
                continue;
            }
            if task["finished"] != true {
                return Err("Kikoeru 已有同编号同步任务尚未结束，请稍后再试。".into());
            }
            if let Some(id) = task["id"].as_str().and_then(|s| Uuid::parse_str(s).ok()) {
                self.prior_tasks.insert(digest(id.as_bytes()));
            }
        }
        Ok(())
    }

    fn remote<'a>(&self, tasks: &'a [Value], target: &Target) -> Option<&'a Value> {
        // Both v0.6.19 and v0.7.0 can omit taskId from a successful POST.
        // Do not adopt an arbitrary task for the same RJ, even on a retry.
        let mut candidates = tasks.iter().filter(|t| {
            t["code"] == self.code
                && t["rootFolderName"] == target.folder
                && t["host"] == self.source
                && t["id"].as_str().is_some_and(|id| {
                    Uuid::parse_str(id).is_ok_and(|uuid| {
                        self.remote_id.as_deref().is_none_or(|known| id == known)
                            && (self.prior_tasks.is_empty()
                                || !self.prior_tasks.contains(&digest(uuid.as_bytes())))
                    })
                })
                && digest(t["treeTracks"].to_string()) == self.signature
        });
        let task = candidates.next()?;
        candidates.next().is_none().then_some(task)
    }

    fn observe(&mut self, task: &Value) {
        self.remote_id = task["id"].as_str().map(str::to_owned);
        self.prior_tasks.clear();
        if ["stop", "finished", "error"]
            .iter()
            .any(|k| !task[k].is_boolean())
        {
            self.set(
                Phase::Failed,
                Some("Kikoeru 返回的同步状态无效，未确认入库。"),
            );
        } else if task["stop"] == true {
            self.set(Phase::Paused, None);
        } else if task["error"] == true {
            self.set(
                Phase::Failed,
                Some("Kikoeru 同步失败，请检查服务器的网络和作品目录。"),
            );
        } else if task["finished"] == true {
            self.set(Phase::ScanPending, None);
            self.scanning_since = None;
            self.order = FileOrder::default();
        } else {
            if self.order.nodes == 0 {
                // Older receipts predate file progress. The caller already
                // checked this remote tree against the original signature.
                self.order = FileOrder::from_tree(&task["treeTracks"]);
            }
            if let Some((count, percent)) =
                task["status"].as_str().and_then(|s| self.order.progress(s))
            {
                // Older samples can arrive after a newer one. A file boundary
                // resets the fraction even when the previous file reached 100%.
                if count > self.processed {
                    self.processed = count;
                    self.current_file_percent = percent;
                } else if count == self.processed {
                    self.current_file_percent = self.current_file_percent.max(percent);
                }
            }
            self.set(Phase::Downloading, None);
        }
    }

    async fn confirmed(&mut self, remote: &Client) -> Result<bool, String> {
        if !remote.contains(&self.code).await? {
            self.verified = None;
            return Ok(false);
        }
        // A completed syncer task can still contain a failed file. Kikoeru
        // does not expose all attachments. Only the selected media determine
        // library readiness; count extra files only when individually visible.
        let paths = indexed_files(&remote.tracks(&self.code).await?);
        let media_count = self.media.iter().filter(|p| paths.contains(*p)).count();
        let attachments = self
            .attachments
            .iter()
            .filter(|p| paths.contains(*p))
            .count();
        self.verified = Some(media_count + attachments);
        Ok(!self.media.is_empty() && media_count == self.media.len())
    }

    async fn save(&self, core: &Arc<Core>, target: &Target) -> Result<(), String> {
        self.persist(core, target, None).await
    }

    async fn persist(
        &self,
        core: &Arc<Core>,
        target: &Target,
        replace: Option<String>,
    ) -> Result<(), String> {
        let scope = key(target);
        let receipt = serde_json::to_string(self).map_err(|_| STORAGE)?;
        let (id, code, active) = (self.id.clone(), self.code.clone(), self.active());
        core.blocking(move |core| {
            let db = core.db.lock().map_err(|_| STORAGE)?;
            let affected = db.execute(
                "INSERT INTO kikoeru_download_jobs(scope,code,id,active,receipt) VALUES(?1,?2,?3,?4,?5)
                 ON CONFLICT(scope,code) DO UPDATE SET id=excluded.id,receipt=excluded.receipt,active=excluded.active
                 WHERE id=excluded.id OR (id=?6 AND active=0)",
                params![scope, code, id, active, receipt, replace],
            ).map_err(|_| STORAGE)?;
            if affected != 1 {
                return Err("本机已有此作品的下载任务，请刷新后查看。".into());
            }
            Ok(())
        }).await
    }
}

async fn load(
    core: &Arc<Core>,
    target: &Target,
    code: Option<&str>,
    id: Option<&str>,
    active: bool,
) -> Result<Vec<Job>, String> {
    let scope = key(target);
    let code = code.map(str::to_owned);
    let id = id.map(str::to_owned);
    core.blocking(move |core| {
        let db = core.db.lock().map_err(|_| STORAGE)?;
        let mut stmt = db
            .prepare(
                "SELECT receipt FROM kikoeru_download_jobs WHERE scope=?1
             AND (?2 IS NULL OR code=?2) AND (?3 IS NULL OR id=?3) AND (NOT ?4 OR active=1)
             ORDER BY rowid DESC",
            )
            .map_err(|_| STORAGE)?;
        let rows = stmt
            .query_map(params![scope, code, id, active], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|_| STORAGE)?;
        rows.map(|row| {
            serde_json::from_str(&row.map_err(|_| STORAGE)?).map_err(|_| STORAGE.to_owned())
        })
        .collect()
    })
    .await
}

pub(super) async fn find(
    core: &Arc<Core>,
    target: &Target,
    code: &str,
) -> Result<Option<Value>, String> {
    // A previously selected account can be disconnected independently of
    // download preferences. Never display its receipts to the new account.
    client(core, target).await?;
    Ok(load(core, target, Some(code), None, false)
        .await?
        .first()
        .map(Job::public))
}

pub(super) async fn submit(
    core: &Arc<Core>,
    target: &Target,
    source: &Value,
    selection: Selection,
) -> Result<Value, String> {
    let _lock = core.services.native_jobs.change.lock().await;
    let mut job = Job::new(source, &selection)?;
    let remote = client(core, target).await?;
    let mut previous = load(core, target, Some(&job.code), None, false)
        .await?
        .pop();
    if let Some(existing) = previous
        .as_ref()
        .filter(|j| !matches!(j.phase, Phase::Completed | Phase::Failed))
    {
        if existing.signature == job.signature {
            return Ok(existing.public());
        }
        return Err("本机已有同编号任务，不能更改文件范围，请先核对任务和库存。".into());
    }
    let (folders, _) = remote.targets().await?;
    if !folders.contains(&target.folder) {
        return Err("目标媒体库已变更，请重新选择。".into());
    }
    if remote.contains(&job.code).await? {
        if let Some(existing) = previous
            .as_ref()
            .filter(|j| j.phase == Phase::Completed && j.signature == job.signature)
        {
            return Ok(existing.public());
        }
        return Err("Kikoeru 已有这部作品，未重复下载。".into());
    }
    let tasks = remote.tasks().await?;
    // A lost task can reappear while the user is choosing files again. Bind
    // the original receipt in that case, even if the job just finished.
    if let Some(existing) = previous.as_mut().filter(|j| j.requires_resubmission()) {
        if let Some(task) = existing.remote(&tasks, target) {
            existing.observe(task);
            existing.save(core, target).await?;
            resume(core, target);
            if existing.signature == job.signature {
                return Ok(existing.public());
            }
            return Err("已找回之前的 Kikoeru 任务，未重复提交。请刷新后核对文件范围。".into());
        }
    }
    job.check_queue(&tasks)?;
    let mut body = json!({
        "code": job.code, "host": job.source,
        "rootFolderName": target.folder, "overwrite": false
    });
    body["treeTracks"] = selection.tree;
    validate_submission(&body)?;
    ensure_current(core, target).await?;
    // Another device may have deleted the work. Replace a stale receipt
    // only for an explicit submission after verifying the live inventory.
    job.persist(core, target, previous.map(|j| j.id)).await?;
    // The request may have been accepted despite a lost response. Reconcile
    // against the server queue instead of automatically posting a second time.
    job.acknowledged = remote.submit(&body).await.is_ok();
    if !job.acknowledged {
        job.set(
            Phase::Preparing,
            Some("尚未收到 Kikoeru 的提交确认，正在核对任务。"),
        );
    }
    resume(core, target);
    job.save(core, target).await?;
    Ok(job.public())
}

async fn control(
    core: &Arc<Core>,
    target: &Target,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    let id = input["jobId"].as_str().ok_or("请选择下载任务。")?;
    let _lock = core.services.native_jobs.change.lock().await;
    let mut job = load(core, target, None, Some(id), false)
        .await?
        .pop()
        .ok_or("下载任务不存在，请刷新列表。")?;
    let remote = client(core, target).await?;
    if action == "retry" && job.phase == Phase::ScanPending {
        if job.error.is_some() {
            job.scanning_since = None;
            job.set(Phase::ScanPending, None);
        }
    } else if action == "pause" && matches!(job.phase, Phase::Preparing | Phase::Downloading)
        || action == "retry" && matches!(job.phase, Phase::Paused | Phase::Failed)
    {
        let tasks = remote.tasks().await?;
        let Some(task) = job.remote(&tasks, target) else {
            if action == "retry" && !job.requires_resubmission() {
                job.set(Phase::Failed, Some(MISSING));
                job.save(core, target).await?;
            }
            return Err(MISSING.into());
        };
        job.observe(task);
        let remote_id = job.remote_id.as_deref().ok_or(MISSING)?;
        if action == "pause" && job.phase == Phase::Downloading {
            ensure_current(core, target).await?;
            remote.control(remote_id, false).await?;
            job.set(Phase::Paused, None);
        } else if action == "retry" && matches!(job.phase, Phase::Paused | Phase::Failed) {
            if task["finished"] != true
                || !task["error"].is_boolean()
                || !task["stop"].is_boolean()
                || !(task["error"] == true || task["stop"] == true)
            {
                return Err("请等待 Kikoeru 停止写入后再继续。".into());
            }
            if tasks.iter().any(|other| {
                other["id"] != remote_id
                    && other["finished"] != true
                    && work_id(&other["code"]).ok().as_ref() == Some(&job.code)
            }) {
                return Err("Kikoeru 已有同编号任务正在下载，未重启此任务。".into());
            }
            ensure_current(core, target).await?;
            remote.control(remote_id, true).await?;
            job.processed = 0;
            job.verified = None;
            job.set(Phase::Downloading, None);
        }
    } else {
        return Err("任务状态已变更，请刷新后重试。".into());
    }
    job.save(core, target).await?;
    resume(core, target);
    Ok(job.public())
}

pub(super) async fn dispatch(
    core: &Arc<Core>,
    target: &Target,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    match action {
        "jobs" => {
            client(core, target).await?;
            let jobs = load(core, target, None, None, false).await?;
            if jobs.iter().any(Job::active) {
                resume(core, target)
            }
            let retry = core
                .services
                .native_jobs
                .running
                .lock()
                .map_err(|_| STORAGE)?
                .get(&key(target))
                .copied()
                .unwrap_or_default();
            Ok(Value::Array(
                jobs.iter()
                    .map(|job| {
                        let mut value = job.public();
                        if retry > 0 && job.active() {
                            value["error"] = json!("暂时无法更新 Kikoeru 任务状态，将自动重试。");
                            value["retryInSeconds"] = json!(retry);
                        }
                        value
                    })
                    .collect(),
            ))
        }
        "pause" | "retry" => control(core, target, action, input).await,
        _ => Err("未知的 Kikoeru 下载任务操作。".into()),
    }
}

// All jobs finishing together share one scoped scan. Mark the attempt before
// sending it; a restart during the request must not trigger a second scan.
async fn refresh(core: &Arc<Core>, target: &Target, jobs: Vec<Job>) -> Result<(), String> {
    let remote = client(core, target).await?;
    let tasks = if jobs.iter().any(|j| j.phase != Phase::ScanPending) {
        remote.tasks().await?
    } else {
        vec![]
    };
    let now = Utc::now().timestamp();
    let mut awaiting = Vec::new();
    for mut job in jobs {
        if job.phase != Phase::ScanPending {
            if let Some(task) = job.remote(&tasks, target) {
                let before = (job.phase, job.processed, job.current_file_percent);
                job.observe(task);
                if job.phase == Phase::Failed && task["error"] == true && task["finished"] == true {
                    // A failed transfer may still have published some tracks.
                    // A read-only check must not start a scan or mask the error.
                    let _ = job.confirmed(&remote).await;
                }
                if (job.phase, job.processed, job.current_file_percent) != before {
                    job.save(core, target).await?
                }
            } else if job.remote_id.is_some() || now.saturating_sub(job.created) >= 30 {
                job.set(Phase::Failed, Some(MISSING));
                job.save(core, target).await?;
            }
        }
        if job.phase != Phase::ScanPending {
            continue;
        }
        let previous_count = job.verified;
        if job.confirmed(&remote).await.unwrap_or(false) {
            job.set(Phase::Completed, None);
            // No further scans for a completed receipt. Avoid carrying a
            // large list of path digests on every future history query.
            job.media.clear();
            job.attachments.clear();
            job.save(core, target).await?;
        } else if let Some(since) = job.scanning_since {
            if now.saturating_sub(since) >= SCAN_WAIT {
                job.set(
                    Phase::ScanPending,
                    Some("尚未确认全部所选音视频入库，请检查同步文件与文件监听状态，再重试入库。"),
                );
                job.save(core, target).await?;
            } else if previous_count != job.verified {
                job.updated = now;
                job.save(core, target).await?;
            }
        } else {
            awaiting.push(job);
        }
    }
    if !awaiting.is_empty() {
        let (folders, watcher) = remote.targets().await?;
        ensure_current(core, target).await?;
        for job in &mut awaiting {
            job.scanning_since = Some(now);
            job.save(core, target).await?;
        }
        if !folders.contains(&target.folder)
            || (!watcher && remote.scan(&target.folder).await.is_err())
        {
            for mut job in awaiting {
                job.set(
                    Phase::ScanPending,
                    Some("未确认 Kikoeru 已开始扫描。请检查目标媒体库和扫描权限，再重试入库。"),
                );
                job.save(core, target).await?;
            }
        }
    }
    Ok(())
}

pub(super) fn resume(core: &Arc<Core>, target: &Target) {
    let scope = key(target);
    let state = &core.services.native_jobs;
    {
        let Ok(mut running) = state.running.lock() else {
            return;
        };
        if running.contains_key(&scope) {
            return;
        }
        running.insert(scope.clone(), 0);
    }
    let core = Arc::downgrade(core);
    let target = target.clone();
    tokio::spawn(async move {
        let mut failures = 0u8;
        loop {
            let Some(core) = core.upgrade() else { return };
            let state = &core.services.native_jobs;
            let lock = state.change.lock().await;
            let jobs = load(&core, &target, None, None, true)
                .await
                .unwrap_or_default();
            if jobs.is_empty() || ensure_current(&core, &target).await.is_err() {
                if let Ok(mut running) = state.running.lock() {
                    running.remove(&scope);
                }
                return;
            }
            if refresh(&core, &target, jobs).await.is_ok() {
                failures = 0;
            } else {
                failures = (failures + 1).min(4);
            }
            if let Ok(mut running) = state.running.lock() {
                running.insert(scope.clone(), if failures > 0 { 3 << failures } else { 0 });
            }
            drop(lock);
            drop(core);
            let delay = if cfg!(test) {
                Duration::from_millis(100)
            } else {
                Duration::from_secs(3 << failures)
            };
            tokio::time::sleep(delay).await;
        }
    });
}

#[cfg(test)]
mod flow;
