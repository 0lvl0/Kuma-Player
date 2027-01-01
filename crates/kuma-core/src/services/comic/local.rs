//! The host grants a directory directly. Renderer requests can only refer to
//! previously granted root IDs, never supply a filesystem path.
use crate::{library, services::history, Core};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::Arc,
};

pub(crate) mod enrich;
#[cfg(any(target_os = "ios", target_os = "android", test))]
mod imports;
pub(crate) mod scan;
mod store;
mod summary;
#[cfg(test)]
mod tests;

#[cfg(target_os = "ios")]
pub(crate) use imports::restore;
pub(crate) use store::works;

const UNAVAILABLE: &str = "无法读写本地音声漫画资料库，请重试。";
const INVALID: &str = "本地音声漫画请求无效，请刷新后重试。";
const MISSING: &str = "未找到这个漫画文件夹，请刷新后重试。";
const BUSY: &str = "正在扫描本地音声漫画，请稍后再试。";
const DISCONNECTED: &str = "无法访问漫画文件夹，已保留原索引。请检查磁盘或文件夹权限。";

pub(crate) fn init(db: &Connection) -> Result<(), String> {
    db.execute_batch(include_str!("local/schema.sql"))
        .map_err(|e| e.to_string())
}

fn catalog(core: &Core) -> Result<std::sync::MutexGuard<'_, Connection>, String> {
    core.db.lock().map_err(|_| UNAVAILABLE.into())
}

fn scan_root(core: &Core, path: &Path, imported: bool) -> Result<Value, String> {
    // Keep all filesystem work off the catalog lock so an unplugged drive
    // cannot stall playback position writes or reading other libraries.
    if !library::is_bound_path(path) || !path.is_dir() {
        return Err(DISCONNECTED.into());
    }
    #[cfg(any(target_os = "ios", target_os = "android", test))]
    if imported {
        imports::verify(core, path)?;
    }
    let entries = scan::scan(path)?;
    if entries.is_empty() {
        return Err("没有找到可播放的漫画视频。请检查文件夹，原索引已保留。".into());
    }
    if !library::is_bound_path(path) {
        return Err(DISCONNECTED.into());
    }
    store::replace(core, path, imported, &entries)
}

/// The directory comes from the native picker, not an IPC argument.
pub(crate) async fn add(core: &Arc<Core>, path: PathBuf) -> Result<Value, String> {
    core.blocking(move |core| {
        let _guard = core.services.local_scan.try_lock().map_err(|_| BUSY)?;
        // A trailing separator can make symlink_metadata follow a directory
        // link. Strip it before checking the final native picker component.
        let path: PathBuf = path.components().collect();
        if !path.is_absolute()
            || !std::fs::symlink_metadata(&path)
                .is_ok_and(|info| info.is_dir() && !scan::linked(&info))
        {
            return Err(INVALID.into());
        }
        let path = library::canonical(&path).map_err(|_| DISCONNECTED)?;
        #[cfg(any(target_os = "ios", target_os = "android"))]
        let imported = true;
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        let imported = false;
        for (_, old, _) in store::directories(&*catalog(core)?, None)? {
            if old != path && (old.starts_with(&path) || path.starts_with(&old)) {
                return Err("所选文件夹与已有漫画目录重叠，请选择其他文件夹。".into());
            }
        }
        scan_root(core, &path, imported)
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RootRequest {
    root_id: Option<u64>,
}

fn change(core: &Core, remove: bool, input: Value) -> Result<Value, String> {
    let _guard = core.services.local_scan.try_lock().map_err(|_| BUSY)?;
    let filter = if input.is_null() {
        None
    } else {
        serde_json::from_value::<RootRequest>(input)
            .map_err(|_| INVALID)?
            .root_id
    };
    if remove && filter.is_none() || filter.is_some_and(|id| id == 0 || id > i64::MAX as u64) {
        return Err(INVALID.into());
    }
    let roots = store::directories(&*catalog(core)?, filter)?;
    if filter.is_some() && roots.is_empty() {
        return Err(MISSING.into());
    }
    // Refresh each grant independently. An absent external drive must not
    // prevent an accessible folder from receiving new editions.
    let mut failure = None;
    for (id, path, imported) in roots {
        if remove {
            return store::remove(core, id, &path, imported);
        }
        if let Err(err) = scan_root(core, &path, imported) {
            failure.get_or_insert(err);
        }
    }
    if let Some(message) = failure {
        return Err(message);
    }
    store::roots(&*catalog(core)?)
}

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
enum Query {
    Page {
        limit: usize,
        cursor: Option<String>,
    },
    Selection {
        ids: Vec<String>,
    },
    Index {},
}

fn list(core: &Core, mut payload: Value) -> Result<Value, String> {
    let db = catalog(core)?;
    if let Some(object) = payload.as_object_mut() {
        if object
            .remove("sourceId")
            .is_some_and(|source| source != "local")
        {
            return Err(INVALID.into());
        }
    }
    let query = if payload.is_null() || payload.as_object().is_some_and(|obj| obj.is_empty()) {
        None
    } else {
        Some(serde_json::from_value(payload).map_err(|_| INVALID)?)
    };
    let mut page = None;
    let selection = match query {
        Some(Query::Page {
            limit: limit @ (12 | 20 | 40 | 60),
            cursor,
        }) => {
            let (ids, next, total) = store::page(&db, limit, cursor.as_deref())?;
            page = Some(json!({"nextCursor":next,"totalCount":total}));
            Some(ids)
        }
        Some(Query::Selection { ids })
            if ids.len() <= 60
                && ids
                    .iter()
                    .all(|id| id.len() <= 256 && id.starts_with("voice-comic:local:work:"))
                && ids.iter().collect::<HashSet<_>>().len() == ids.len() =>
        {
            Some(ids)
        }
        Some(Query::Index {}) => {
            return store::index(core, &db).map(Value::Array);
        }
        None => None,
        _ => return Err(INVALID.into()),
    };
    let mut rows = works(core, &db, selection.as_deref())?;
    history::local_merge(&db, &mut rows)?;
    if let Some(mut result) = page {
        result["items"] = Value::Array(rows);
        return Ok(result);
    }
    Ok(Value::Array(rows))
}

pub(crate) async fn dispatch(
    core: &Arc<Core>,
    action: &str,
    payload: Value,
) -> Result<Value, String> {
    let action = action.to_owned();
    core.blocking(move |core| match action.as_str() {
        "localRoots" => store::roots(&*catalog(core)?),
        "localList" => list(core, payload),
        "localRescan" | "localRemove" => change(core, action == "localRemove", payload),
        _ => Err(INVALID.into()),
    })
    .await
}
