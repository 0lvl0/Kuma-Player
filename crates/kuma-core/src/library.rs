//! Shared catalog service. Only a native directory picker can authorize a new
//! filesystem root. Browser messages can rescan previously authorized roots.
use crate::Core;
use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

mod collections;
mod files;
mod identity;
#[cfg(any(target_os = "ios", target_os = "android", test))]
mod imports;
#[cfg(any(target_os = "ios", test))]
pub(crate) mod ios_imports;
mod metadata;
#[cfg(any(target_os = "ios", target_os = "android", test))]
mod mobile_import;
mod network;
pub(crate) mod offline;
pub(crate) mod playback;
mod roots;
mod scan;
#[cfg(test)]
mod tests;

pub use files::match_subtitle;
pub(crate) use files::SubtitleIndex;
pub(crate) use metadata::repair_downloaded_covers;
#[cfg(any(target_os = "ios", target_os = "android", test))]
pub use mobile_import::import_files;
pub(crate) use playback::refresh_track_links;
pub use roots::{mark_remote, remote_roots, update_remote, upsert_remote};
#[cfg(any(target_os = "ios", target_os = "android", test))]
pub use scan::discard_failed_import;
pub use scan::{allow_scan, classify, is_bound_path, ScanState};

type Fallible<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

pub fn init(db: &Connection) -> Result<(), String> {
    db.execute_batch(include_str!("library/schema.sql"))
        .and_then(|_| metadata::init(db))
        .map_err(|e| e.to_string())
}

fn lock<T>(mutex: &Mutex<T>) -> Fallible<MutexGuard<'_, T>> {
    mutex
        .lock()
        .map_err(|_| "资料库忙，请重新打开应用。".into())
}

async fn with_catalog<T: Send + 'static>(
    core: &Arc<Core>,
    operation: impl FnOnce(&Core, &Connection) -> Fallible<T> + Send + 'static,
) -> Fallible<T> {
    let core = core.clone();
    tokio::task::spawn_blocking(move || {
        let db = lock(&core.db)?;
        operation(&core, &db)
    })
    .await?
}

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn required(v: &Value, max: usize) -> Fallible<&str> {
    v.as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= max && !s.contains('\0'))
        .ok_or_else(|| "资料库参数无效。".into())
}

fn index(v: &Value) -> Fallible<u64> {
    v.as_u64()
        .filter(|n| *n > 0 && *n <= i64::MAX as u64)
        .ok_or_else(|| "编号无效。".into())
}

fn decoded(text: Option<String>) -> Value {
    text.and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn owns_file(db: &Connection, path: &str) -> bool {
    if !Path::new(path).is_absolute() {
        return false;
    }
    db.query_row(
        "SELECT EXISTS (
          SELECT 1 FROM media_files m JOIN works w ON m.work_id=w.id JOIN readable_local_roots r ON w.root_id=r.id
          WHERE m.path=?1
          UNION ALL
          SELECT 1 FROM works w JOIN readable_local_roots r ON w.root_id=r.id
          WHERE w.cover_path=?1
        )", [path], |r| r.get(0),
    ).unwrap_or(false)
}

pub async fn dispatch(core: &Arc<Core>, channel: &str, payload: Value) -> Result<Value, String> {
    handle(core, channel, payload)
        .await
        .map_err(|e| e.to_string())
}

async fn handle(core: &Arc<Core>, channel: &str, payload: Value) -> Fallible<Value> {
    match channel {
        #[cfg(any(target_os = "ios", target_os = "android", test))]
        "library:manageImport" => return imports::manage(core, &payload).await,
        "library:offline" => return offline::dispatch(core, payload).await,
        "library:scan" => return scan::start(core, &payload).await,
        "library:scanPause" | "library:scanResume" | "library:scanStop" => {
            return core.scan.control(channel, payload["batch"].as_u64())
        }
        "library:refreshMetadata" => return metadata::refresh(core, &payload).await,
        "library:reconnectRoot" => return network::reconnect(core, &payload).await,
        "library:listWorks" if payload.get("queueWorkIds").is_none() => {
            network::refresh(core);
        }
        "library:listRoots" if payload["checkReachability"] != false => {
            let _ = tokio::time::timeout(Duration::from_secs(1), network::refresh(core)).await;
        }
        _ => {}
    }
    // Only active requests participate. Queued rows are removed together with
    // the exact work, and a rescan can never inherit an old request's result.
    let pending = if channel == "library:clearPendingMetadataWorks" {
        Some(core.scan.pending.clone().write_owned().await)
    } else {
        None
    };
    let core = core.clone();
    let channel = channel.to_owned();
    tokio::task::spawn_blocking(move || {
        let _pending = pending;
        let db = lock(&core.db)?;
        match channel.as_str() {
            "library:listRoots" | "library:clearRootIndex" => {
                let result = if channel == "library:listRoots" {
                    Value::Array(roots::list(&db, payload["type"].as_str())?)
                } else {
                    let id = index(&payload["rootId"])?;
                    #[cfg(any(target_os = "ios", target_os = "android", test))]
                    {
                        let mut root = roots::by_id(&db, id)?;
                        imports::annotate(&core, &db, std::slice::from_mut(&mut root))?;
                        if root["imported"] == true {
                            return Err("请在本机来源中管理导入副本。".into());
                        }
                    }
                    roots::clear(&core, &db, id)?
                };
                #[cfg(any(target_os = "ios", target_os = "android", test))]
                let result = {
                    let mut result = result;
                    if let Some(roots) = result.as_array_mut() {
                        imports::annotate(&core, &db, roots)?;
                    }
                    result
                };
                Ok(result)
            }
            "library:listWorks" => match payload.get("queueWorkIds") {
                Some(ids) => files::queue_works(&core, &db, ids),
                None if payload["recentOnly"] == true => files::recent(&core, &db),
                None => files::list(&core, &db),
            },
            "library:workFiles" => files::detail(&core, &db, required(&payload, 8192)?),
            "library:searchMedia" => files::search(&db, &payload),
            "library:clearPendingMetadataWorks" => metadata::clear(&db, &payload),
            "library:updateWork" => metadata::edit(&db, &payload),
            c if c.starts_with("playback:") => playback::request(&core, &db, c, &payload),
            c if c.starts_with("collection:") || c.starts_with("favorite:") => {
                collections::request(&core, &db, c, payload)
            }
            _ => Err(format!("未知资料库操作 {channel}").into()),
        }
    })
    .await?
}
