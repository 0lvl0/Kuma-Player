//! An explicit download becomes an independent local album. The renderer
//! chooses entries from a fresh server manifest, never a URL or a disk path.
use super::*;
use crate::{kikoeru, media::offline as transfer};
use files::IndexedFile;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use tokio_util::sync::CancellationToken;

mod artwork;
mod catalog;
mod details;
mod lookup;
mod sizes;
#[cfg(test)]
mod tests;
pub(crate) use catalog::recover;
pub(crate) use lookup::playback_file;

pub(crate) struct OfflinePlaybackFile {
    pub(crate) work: u64,
    pub(crate) slot: u64,
    pub(crate) path: String,
    pub(crate) size: u64,
}

// Keep stream URLs, grants and local storage paths out of progress snapshots.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProgressFile {
    relative_path: String,
    size_bytes: Option<u64>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    work_id: String,
    title: String,
    relative_path: String,
    completed: usize,
    total: usize,
    bytes: u64,
    file_bytes: u64,
    file_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    job_id: Option<String>,
    #[serde(skip)]
    files: Vec<ProgressFile>,
    #[serde(skip)]
    cancel: CancellationToken,
}

impl Job {
    // Publish the id with the final transfer order, never during preparation.
    fn start(&mut self, files: Vec<ProgressFile>) {
        self.job_id = Some(uuid::Uuid::new_v4().to_string());
        self.total = files.len();
        self.files = files;
        self.select_current();
    }

    fn select_current(&mut self) {
        self.file_bytes = 0;
        if let Some(next) = self.files.get(self.completed) {
            self.relative_path.clone_from(&next.relative_path);
            self.file_size = next.size_bytes;
        } else {
            self.relative_path.clear();
            self.file_size = None;
        }
    }

    // Readers must never see the next index paired with the previous file.
    fn committed(&mut self, size: u64, total_bytes: u64) {
        self.files[self.completed].size_bytes = Some(size);
        self.completed += 1;
        self.bytes = total_bytes;
        self.select_current();
    }

    fn progress(&self, request: &Value) -> Value {
        let mut result = json!(self);
        let Some(id) = self.job_id.as_deref() else {
            return result;
        };
        let known = request["knownCompleted"]
            .as_u64()
            .filter(|&n| n <= self.completed as u64 && request["knownJobId"].as_str() == Some(id));
        if let Some(known) = known {
            let added = &self.files[known as usize..self.completed];
            if !added.is_empty() {
                result["completedSizes"] = added.iter().map(|f| json!(f.size_bytes)).collect();
            }
        } else {
            result["files"] = json!(self.files);
        }
        result
    }
}

#[derive(Default)]
pub(crate) struct State {
    operation: tokio::sync::Mutex<()>,
    job: Mutex<Option<Job>>,
    sizes: Mutex<sizes::Check>,
}

impl State {
    pub(crate) fn cancel_source(&self, root: u64) {
        if let Ok(check) = self.sizes.lock() {
            check.cancel_source(root);
        }
        if let Ok(job) = self.job.lock() {
            if let Some(job) = job
                .as_ref()
                .filter(|job| job.work_id.starts_with(&format!("kikoeru:root-{root}:")))
            {
                job.cancel.cancel();
            }
        }
    }
}

struct Reset<'a>(&'a State);
impl Drop for Reset<'_> {
    fn drop(&mut self) {
        if let Ok(mut job) = self.0.job.lock() {
            *job = None;
        }
    }
}

pub(super) fn directory(core: &Core) -> Fallible<PathBuf> {
    Ok(scan::canonical(&core.data_dir)?
        .join("imports")
        .join("KumaOffline"))
}

pub(crate) fn present(path: &str, size: u64) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() == size)
}

fn local_id(scope: &str, remote: &str) -> String {
    let hash = Sha256::digest(format!("{scope}/{remote}"));
    format!("local:offline:{}", hex::encode(hash))
}

pub(super) async fn dispatch(core: &Arc<Core>, p: Value) -> Fallible<Value> {
    let state = &core.offline;
    match p["op"].as_str() {
        Some("matches") => {
            with_catalog(core, move |_, db| lookup::matches(db, &p["workIds"])).await
        }
        Some("repairMetadata") => Box::pin(details::repair(core)).await,
        Some("summary") if p["verify"] != true => with_catalog(core, catalog::summary).await,
        Some("list" | "summary") => {
            let summary = p["op"] == "summary";
            let filter = if summary || p["workId"].is_null() {
                None
            } else {
                let id = required(&p["workId"], 512)?;
                Some(if id.starts_with("local:offline:") {
                    id.to_owned()
                } else {
                    local_id(&kikoeru::queue_scope(core, id)?, id)
                })
            };
            let core = core.clone();
            tokio::task::spawn_blocking(move || catalog::list(&core, filter, summary)).await?
        }
        Some("sizes" | "cancelSizes") => sizes::dispatch(core, &p).await,
        Some("progress") => Ok(lock(&state.job)?
            .as_ref()
            .map_or(Value::Null, |job| job.progress(&p))),
        Some("cancel") => {
            if let Some(job) = lock(&state.job)?.as_ref() {
                if job.work_id == p["workId"] {
                    job.cancel.cancel();
                }
            }
            Ok(Value::Null)
        }
        Some("download") | Some("remove") => {
            let _guard = state
                .operation
                .try_lock()
                .map_err(|_| "请等待当前离线任务结束。")?;
            if p["op"] == "remove" {
                return with_catalog(core, move |core, db| catalog::remove(core, db, &p)).await;
            }
            let _reset = Reset(state);
            // Keep the parallel catalog and manifest requests off the stack
            // of every caller of the shared command dispatcher.
            Box::pin(download(core, p)).await
        }
        _ => Err("未知离线操作。".into()),
    }
}

struct Selection<'a> {
    work: &'a str,
    upstream: &'a str,
    root: u64,
    wanted: HashMap<&'a str, &'a str>,
}

fn selection(p: &Value, cover_only: bool, limit: usize) -> Fallible<Selection<'_>> {
    let work = required(&p["workId"], 512)?;
    let upstream = required(&p["upstreamId"], 128)?;
    let root = work
        .strip_prefix("kikoeru:root-")
        .and_then(|s| s.split_once(':'))
        .filter(|(_, id)| *id == upstream)
        .and_then(|(root, _)| root.parse::<u64>().ok())
        .ok_or("无效的在线作品。")?;
    let selected = p["selected"]
        .as_array()
        .filter(|a| a.is_empty() == cover_only && a.len() <= limit)
        .ok_or("请先选择需要下载的文件。")?;
    let mut wanted = HashMap::new();
    for item in selected {
        let relative = required(&item["relativePath"], 8192)?;
        if wanted
            .insert(relative, required(&item["id"], 8192)?)
            .is_some()
        {
            return Err("所选文件路径重复，请回到作品详情点「刷新数据」后重试。".into());
        }
    }
    Ok(Selection {
        work,
        upstream,
        root,
        wanted,
    })
}

struct Plan {
    files: Vec<Value>,
    order: HashMap<String, usize>,
    expected: u64,
}

// Estimates and transfers must select the same original files. Never accept
// renderer-provided links, stale IDs or ambiguous paths for either operation.
fn plan(
    mut manifest: Value,
    wanted: &HashMap<&str, &str>,
    saved: &[IndexedFile],
    missing: &HashSet<String>,
) -> Fallible<Plan> {
    let mut plan = vec![];
    let mut order = HashMap::new();
    let indexed: HashMap<_, _> = saved.iter().map(|f| (f.relative.as_str(), f)).collect();
    let mut seen = HashSet::new();
    let mut expected = 0u64;
    for key in ["mediaFiles", "subtitleFiles"] {
        for mut item in manifest[key]
            .take()
            .as_array_mut()
            .ok_or("缺少作品目录。")?
            .drain(..)
        {
            let relative = required(&item["relativePath"], 32768)?;
            if wanted.contains_key(relative) || indexed.contains_key(relative) {
                order.insert(relative.to_owned(), order.len());
            }
            let Some(id) = wanted.get(relative) else {
                continue;
            };
            let kind = classify(Path::new(relative)).ok_or("不支持所选文件的格式。")?;
            if !seen.insert(relative.to_owned())
                || item["id"] != **id
                || (if key == "subtitleFiles" {
                    kind != "subtitle"
                } else {
                    item["type"] != kind
                })
            {
                return Err("文件目录已变化或存在同名文件，请重新选择。".into());
            }
            if let Some(old) = indexed
                .get(relative)
                .filter(|_| !missing.contains(relative))
            {
                if !lookup::compatible(&old.kind, old.size, old.remote_id.as_deref(), kind, &item) {
                    return Err(
                        "同一路径已有不同版本，请先在「本地缓存」中移除旧文件再重新缓存。".into(),
                    );
                }
                continue;
            }
            expected = expected.saturating_add(item["sizeBytes"].as_u64().unwrap_or_default());
            item["type"] = json!(kind);
            plan.push(item);
        }
    }
    if seen.len() != wanted.len() {
        return Err("文件目录已变化，请回到作品详情点「刷新数据」后重试。".into());
    }
    Ok(Plan {
        files: plan,
        order,
        expected,
    })
}

async fn download(core: &Arc<Core>, p: Value) -> Fallible<Value> {
    let cover_only = p["coverOnly"] == true;
    let Selection {
        work,
        upstream,
        root,
        wanted,
    } = selection(&p, cover_only, 10_000)?;
    let scope = kikoeru::queue_scope(core, work)?;
    let stable = local_id(&scope, work);
    let title = required(&p["title"], 8192)?;
    let cancel = CancellationToken::new();
    *lock(&core.offline.job)? = Some(Job {
        work_id: work.into(),
        title: title.into(),
        total: wanted.len().max(1),
        cancel: cancel.clone(),
        ..Default::default()
    });
    let cancelled = || json!({"id":stable, "added":0, "cancelled":true, "coverSaved":false});
    let cover = artwork::fetch(core, &p, root, &stable, &scope, &cancel);
    if cover_only {
        // An explicit retry never asks for the track manifest or transfers media.
        let pending = cover.await;
        if cancel.is_cancelled() {
            return Ok(cancelled());
        }
        let saved = artwork::publish(core, &stable, pending, Some(&cancel)).await?;
        return Ok(json!({"id":stable,"added":0,"cancelled":false,"coverSaved":saved}));
    }
    // Reuse the detail already loaded by the picker. Older clients and a
    // sparse catalog entry can reach the transfer before that read finishes.
    let mut fields = json!({});
    details::merge(&mut fields, &p);
    let extra = async {
        Ok(if fields["offlineMetadata"] == true {
            None
        } else {
            details::fetch(core, root, &scope, work).await
        })
    };
    let tracks = kikoeru::dispatch(
        core,
        "kikoeru:getTracks",
        json!({
            "rootId":root, "workId":upstream, "download":true
        }),
    );
    let (manifest, fetched) = tokio::select! {
        _ = cancel.cancelled() => return Ok(cancelled()),
        value = async { tokio::try_join!(tracks, extra) } => value?,
    };
    let mut language = p["language"].clone();
    if let Some(detail) = fetched {
        details::merge(&mut fields, &detail);
        if detail["metadataJson"]["language"].is_string()
            || !language.is_string()
            || language == "unknown"
        {
            language = detail["language"].clone();
        }
    }
    if fields["durationMs"].is_null() {
        if let Some(duration) = details::duration(&manifest) {
            fields["durationMs"] = json!(duration);
        }
    }
    let (dir, mut saved, missing) = tokio::task::spawn_blocking({
        let (core, key, cancel) = (core.clone(), stable.clone(), cancel.clone());
        move || catalog::prepare(&core, &key, &cancel)
    })
    .await??;
    if cancel.is_cancelled() {
        return Ok(cancelled());
    }
    let Plan {
        files: mut plan,
        order,
        expected,
    } = plan(manifest, &wanted, &saved, &missing)?;
    let has_media = saved
        .iter()
        .any(|f| matches!(f.kind.as_str(), "audio" | "video") && !missing.contains(&f.relative));
    if !has_media
        && !plan
            .iter()
            .any(|f| f["type"] == "audio" || f["type"] == "video")
    {
        return Err("首次下载请至少选择一条音频或视频。".into());
    }
    transfer::check_space(&dir, expected)?;
    plan.sort_by_key(|f| f["type"] != "audio" && f["type"] != "video");
    let files = plan
        .iter()
        .map(|item| {
            Ok(ProgressFile {
                relative_path: required(&item["relativePath"], 8192)?.to_owned(),
                size_bytes: item["sizeBytes"].as_u64().filter(|n| *n > 0),
            })
        })
        .collect::<Fallible<Vec<_>>>()?;
    if let Some(job) = lock(&core.offline.job)?.as_mut() {
        job.start(files);
    }
    let order = Arc::new(order);
    let mut added = 0;
    let files = async {
        // Publish each completed file before fetching the next. If downloads are
        // interrupted, a retry skips already published entries.
        let mut total = 0u64;
        for track in &plan {
            let relative = required(&track["relativePath"], 8192)?.to_owned();
            let progress = |n, expected| {
                if let Ok(mut job) = core.offline.job.lock() {
                    if let Some(job) = job.as_mut() {
                        job.bytes = total + n;
                        job.file_bytes = n;
                        if job.file_size != expected {
                            job.file_size = expected;
                            job.files[job.completed].size_bytes = expected;
                        }
                    }
                }
            };
            let (temp, size) = tokio::select! {
                biased;
                _ = cancel.cancelled() => break,
                value = transfer::save(core, &scope, track, &dir, progress) => value?,
            };
            let file = IndexedFile {
                relative,
                kind: required(&track["type"], 16)?.to_owned(),
                remote_id: Some(required(&track["id"], 8192)?.to_owned()),
                duration: track["durationMs"].as_u64(),
                size,
                ..Default::default()
            };
            let (key, mut body, account, link) = (
                stable.clone(),
                json!({"title":title, "creator":p["creator"],"append":added>0,
                "rjCode":p["rjCode"],"workId":work}),
                scope.clone(),
                track["path"].clone(),
            );
            if added == 0 {
                body["language"] = language.clone();
                body["metadataJson"] = fields.take();
            }
            let order = order.clone();
            saved = with_catalog(core, move |core, db| {
                if !kikoeru::playback_grant(
                    db,
                    required(&link, 32768)?,
                    required(&body["workId"], 512)?,
                    &account,
                ) {
                    return Err("账号或来源已变更，请重新打开作品。".into());
                }
                let pending = catalog::PendingFile { file, temp };
                catalog::commit(core, db, &key, &body, saved, pending, &order)
            })
            .await?;
            total += size;
            added += 1;
            if let Some(job) = lock(&core.offline.job)?.as_mut() {
                job.committed(size, total);
            }
        }
        Fallible::Ok(())
    };
    // Fetch concurrently, but reserve disk space for all requested media first.
    let (result, pending) = tokio::join!(files, cover);
    // Cancelling stops network I/O, but a complete thumbnail belongs to the
    // files already committed. Finish that local write before reporting errors.
    let cover_saved = if pending.is_some() && (added > 0 || has_media) {
        artwork::publish(core, &stable, pending, (added == 0).then_some(&cancel))
            .await
            .unwrap_or(false)
    } else {
        false
    };
    result?;
    Ok(
        json!({"id":stable, "added":added, "cancelled":cancel.is_cancelled(), "coverSaved":cover_saved}),
    )
}
