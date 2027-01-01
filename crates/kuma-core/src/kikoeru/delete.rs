//! The server deletes by numeric id. Bind each confirmation to the exact
//! account, route and work directory that the user actually inspected.
use super::*;
use crate::services::{clear_deleted_receipts, ensure_delete_idle, rj_code};

#[cfg(test)]
mod tests;

const CHANGED: &str = "作品、目录或连接已变更，请重新打开作品核对。";
const INVALID: &str = "删除确认已失效，请重新核对作品。";
const DENIED: &str = "无法核对自建库，请检查 Kikoeru 版本和管理员权限。";

pub(super) struct Confirmation {
    id: String,
    issued: Instant,
    target: Target,
}

#[derive(PartialEq)]
struct Target {
    root: Root,
    endpoint: String,
    code: String,
    number: u32,
    title: String,
    library: String,
    folder: String,
    // Keep absolute paths on the Rust side. Account for a remount even
    // if the library alias and relative directory remain unchanged.
    path: String,
    can_delete_files: bool,
}

fn requested(input: &Value) -> Result<(u64, String), String> {
    let raw = identifier(&input["workId"])?;
    let code = if raw.bytes().all(|b| b.is_ascii_digit()) {
        rj_code(&json!(format!("RJ{raw}")))?
    } else {
        rj_code(&json!(raw))?
    };
    Ok((positive(&input["rootId"])?, code))
}

fn local_directory(info: &Value, dir: &str) -> bool {
    let folder = &info["rootFolder"];
    if info["writable"] != true || folder["writable"] != true || folder["type"] != "local" {
        return false;
    }
    let (Some(path), Some(full)) = (folder["path"].as_str(), info["fullPath"].as_str()) else {
        return false;
    };
    let relative = dir.replace('\\', "/");
    !path.is_empty()
        && !relative.split('/').any(|p| {
            matches!(p.trim(), "" | "." | "..")
                || p.contains(':')
                || p.chars().any(char::is_control)
        })
        && full.replace('\\', "/")
            == format!(
                "{}/{}",
                path.replace('\\', "/").trim_end_matches('/'),
                relative
            )
}

async fn inspect(core: &Arc<Core>, root_id: u64, code: String) -> Result<Target, String> {
    let root = core
        .blocking(move |core| {
            inventory_scopes(&*database(core)?)?
                .0
                .into_iter()
                .find(|r| {
                    r.id == root_id
                        && !is_asmr(&r.base)
                        && normalize(&r.base).as_ref().ok() == Some(&r.base)
                })
                .ok_or_else(|| invalid("只能删除自建 Kikoeru 中的作品。"))
        })
        .await?;
    let number = code[2..].parse::<u32>().map_err(|_| INVALID)?;
    // Resolve a route once, then pin all reads and the eventual write to it.
    let (admin, endpoint) = session::request_with_endpoint(core, &root, "/api/config/admin", None)
        .await
        .map_err(|_| DENIED)?;
    let libraries = admin["config"]["rootFolders"].as_array().ok_or(DENIED)?;
    let work_path = format!("/api/work/{number}");
    let info_path = format!("{work_path}/fileinfo");
    let read = |path| session::authenticated(core, &endpoint, Some(&root), path, None);
    let (work, info, tasks) =
        tokio::try_join!(read(&work_path), read(&info_path), read("/api/syncer/task"))?;
    if count(&work["id"]) != Some(u64::from(number)) {
        return Err(CHANGED.into());
    }
    let title = clean(&work["title"])
        .or_else(|| clean(&work["name"]))
        .ok_or(CHANGED)?
        .to_owned();
    let library = clean(&info["rootFolder"]["name"])
        .ok_or(CHANGED)?
        .to_owned();
    let folder = info["dir"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(CHANGED)?
        .to_owned();
    let mut matching = libraries.iter().filter(|item| item["name"] == library);
    let cfg = matching.next().ok_or(CHANGED)?;
    if matching.next().is_some() || work["root_folder"].as_str().is_some_and(|s| s != library) {
        return Err(CHANGED.into());
    }
    let can_delete_files =
        (cfg.get("type").is_none() || cfg["type"] == "local") && local_directory(&info, &folder);
    let queue = tasks["info"]
        .as_array()
        .filter(|_| tasks["success"] == true)
        .ok_or(DENIED)?;
    if queue
        .iter()
        .any(|t| t["finished"] != true && rj_code(&t["code"]).is_ok_and(|s| s == code))
    {
        return Err("这部作品还有同步任务在运行，请等待任务结束。".into());
    }
    // Kikoeru indexes a work once across its libraries. A sync into another
    // folder on this account may still be waiting for that shared index.
    let folders: Vec<_> = libraries
        .iter()
        .filter_map(|item| item["name"].as_str().map(str::to_owned))
        .collect();
    ensure_delete_idle(core, root_id, &root.scope(), &folders, &code).await?;
    root.check_current(core).await?;
    Ok(Target {
        root,
        endpoint,
        code,
        number,
        title,
        library,
        folder,
        path: info["rootFolder"]["path"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
        can_delete_files,
    })
}

pub(super) async fn prepare(core: &Arc<Core>, input: &Value) -> Result<Value, String> {
    let (id, code) = requested(input)?;
    let _lock = core.services.native_jobs.change.lock().await;
    let target = inspect(core, id, code).await?;
    let confirmation = uuid::Uuid::new_v4().to_string();
    let result = json!({
        "confirmationId":confirmation, "serverUrl":target.endpoint, "workId":target.code,
        "title":target.title,"rootFolderName":target.library,"folder":target.folder,
        "canDeleteFiles":target.can_delete_files
    });
    *core.kikoeru.pending_delete.lock().map_err(|_| INVALID)? = Some(Confirmation {
        id: confirmation,
        issued: Instant::now(),
        target,
    });
    Ok(result)
}

pub(super) async fn execute(core: &Arc<Core>, input: &Value) -> Result<Value, String> {
    let (id, code) = requested(input)?;
    let files = input["deleteFiles"].as_bool().ok_or(INVALID)?;
    let _lock = core.services.native_jobs.change.lock().await;
    let preview = {
        let mut pending = core.kikoeru.pending_delete.lock().map_err(|_| INVALID)?;
        pending
            .take_if(|p| input["confirmationId"] == p.id)
            .ok_or(INVALID)?
    };
    if preview.issued.elapsed() > Duration::from_secs(300)
        || preview.target.root.id != id
        || preview.target.code != code
        || (files && (!preview.target.can_delete_files || input["confirmCode"] != code))
    {
        return Err(INVALID.into());
    }
    let target = inspect(core, id, code).await?;
    if target != preview.target {
        return Err(CHANGED.into());
    }
    let result =
        session::delete_work(core, &target.root, &target.endpoint, target.number, files).await?;
    let removed = files && result["remoteFilesKept"] == false;
    let mut warnings = Vec::new();
    if files && !removed {
        warnings.push("库记录已移除，未确认作品目录已删除，请到 Kikoeru 核对。");
    }
    if clear_deleted_receipts(
        core,
        id,
        &target.root.scope(),
        &[target.library],
        &target.code,
    )
    .await
    .is_err()
    {
        warnings.push("本机下载任务记录清理失败，请刷新任务列表。");
    }
    let warning = (!warnings.is_empty()).then(|| warnings.join(" "));
    Ok(json!({"workId":target.code,"filesDeleted":removed,"warning":warning}))
}
