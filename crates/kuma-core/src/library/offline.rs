//! An explicit download becomes an independent local album. The renderer
//! chooses entries from a fresh server manifest, never a URL or a disk path.
use super::*;
use crate::{kikoeru, media::offline as transfer};
use files::IndexedFile;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use tokio_util::sync::CancellationToken;

mod catalog;
#[cfg(test)]
mod tests;
pub(crate) use catalog::recover;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    work_id: String,
    title: String,
    relative_path: String,
    completed: usize,
    total: usize,
    bytes: u64,
    #[serde(skip)]
    cancel: CancellationToken,
}

#[derive(Default)]
pub(crate) struct State {
    operation: tokio::sync::Mutex<()>,
    job: Mutex<Option<Job>>,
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

pub(super) fn present(path: &str, size: u64) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() == size)
}

fn local_id(scope: &str, remote: &str) -> String {
    let hash = Sha256::digest(format!("{scope}/{remote}"));
    format!("local:offline:{}", hex::encode(hash))
}

pub(super) async fn dispatch(core: &Arc<Core>, p: Value) -> Fallible<Value> {
    let state = &core.offline;
    match p["op"].as_str() {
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
        Some("progress") => Ok(json!(*lock(&state.job)?)),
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
            download(core, p).await
        }
        _ => Err("未知离线操作。".into()),
    }
}

async fn download(core: &Arc<Core>, p: Value) -> Fallible<Value> {
    let work = required(&p["workId"], 512)?;
    let upstream = required(&p["upstreamId"], 128)?;
    let root = work
        .strip_prefix("kikoeru:root-")
        .and_then(|s| s.split_once(':'))
        .filter(|(_, id)| *id == upstream)
        .and_then(|(root, _)| root.parse::<u64>().ok())
        .ok_or("无效的在线作品。")?;
    let scope = kikoeru::queue_scope(core, work)?;
    let stable = local_id(&scope, work);
    let selected = p["selected"]
        .as_array()
        .filter(|a| !a.is_empty() && a.len() <= 10000)
        .ok_or("请先选择需要下载的文件。")?;
    let mut wanted = HashMap::new();
    for item in selected {
        let relative = required(&item["relativePath"], 8192)?;
        if wanted
            .insert(relative, required(&item["id"], 8192)?)
            .is_some()
        {
            return Err("所选文件路径重复，请刷新文件后重试。".into());
        }
    }
    let title = required(&p["title"], 8192)?;
    let cancel = CancellationToken::new();
    *lock(&core.offline.job)? = Some(Job {
        work_id: work.into(),
        title: title.into(),
        total: wanted.len(),
        cancel: cancel.clone(),
        ..Default::default()
    });
    let cancelled = |added: usize| json!({"id": stable, "added":added,"cancelled":true});
    let mut manifest = tokio::select! {
        _ = cancel.cancelled() => return Ok(cancelled(0)),
        value = kikoeru::dispatch(core,"kikoeru:getTracks",json!({"rootId":root,"workId":upstream,"download":true})) => value?,
    };
    let (dir, mut saved) = tokio::task::spawn_blocking({
        let (core, key, cancel) = (core.clone(), stable.clone(), cancel.clone());
        move || catalog::prepare(&core, &key, &cancel)
    })
    .await??;
    if cancel.is_cancelled() {
        return Ok(cancelled(0));
    }
    let mut plan = vec![];
    let mut order = HashMap::new();
    let existing: HashSet<_> = saved.iter().map(|f| f.relative.as_str()).collect();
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
            if wanted.contains_key(relative) || existing.contains(relative) {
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
            if existing.contains(relative) {
                continue;
            }
            expected = expected.saturating_add(item["sizeBytes"].as_u64().unwrap_or_default());
            item["type"] = json!(kind);
            plan.push(item);
        }
    }
    if seen.len() != wanted.len() {
        return Err("文件目录已变化，请刷新文件后重试。".into());
    }
    if !saved
        .iter()
        .any(|f| matches!(f.kind.as_str(), "audio" | "video"))
        && !plan
            .iter()
            .any(|f| f["type"] == "audio" || f["type"] == "video")
    {
        return Err("首次下载请至少选择一条音频或视频。".into());
    }
    transfer::check_space(&dir, expected)?;
    plan.sort_by_key(|f| f["type"] != "audio" && f["type"] != "video");
    let order = Arc::new(order);
    // Publish each completed file before fetching the next. If downloads are
    // interrupted, a retry skips already published entries.
    let mut total = 0u64;
    let mut added = 0;
    for track in &plan {
        let relative = required(&track["relativePath"], 8192)?.to_owned();
        if let Some(job) = lock(&core.offline.job)?.as_mut() {
            job.relative_path.clone_from(&relative);
            job.completed = added;
            job.total = plan.len();
        }
        let progress = |n| {
            if let Ok(mut job) = core.offline.job.lock() {
                if let Some(job) = job.as_mut() {
                    job.bytes = total + n;
                }
            }
        };
        let (temp, size) = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Ok(cancelled(added)),
            value = transfer::save(core, &scope, track, &dir, progress) => value?,
        };
        let file = IndexedFile {
            relative,
            kind: required(&track["type"], 16)?.to_owned(),
            duration: track["durationMs"].as_u64(),
            size,
            ..Default::default()
        };
        let (key, body, account, link) = (
            stable.clone(),
            json!({"title":title, "creator":p["creator"],"append":added>0,
            "rjCode":p["rjCode"],"workId":work}),
            scope.clone(),
            track["path"].clone(),
        );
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
    }
    Ok(json!({"id":stable, "added":added, "cancelled":false}))
}
