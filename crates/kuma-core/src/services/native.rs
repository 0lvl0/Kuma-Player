//! Reuse the signed-in Kikoeru account and the existing downloader UI. A
//! target identifies a particular library/account, not just a server URL.
use super::{inventory as catalog, Service};
use crate::{
    kikoeru::native::{connect, Client},
    Core,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) mod jobs;
mod source;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Target {
    pub(super) root_id: u64,
    pub(super) folder: String,
    scope: String,
    pub(super) watcher: bool,
    pub(super) base: String,
}

const CHANGED: &str = "下载目标或登录账号已变更，请重新选择自建库和作品根目录。";

async fn client(core: &Arc<Core>, target: &Target) -> Result<Client, String> {
    let server = connect(core, target.root_id).await?;
    if server.scope() != target.scope || server.base() != target.base {
        return Err(CHANGED.into());
    }
    Ok(server)
}

async fn ensure_current(core: &Arc<Core>, target: &Target) -> Result<(), String> {
    let saved = core
        .blocking(|core| Ok(Service::Nas.read(core)?.native))
        .await?;
    if saved.as_ref() != Some(target) {
        return Err(CHANGED.into());
    }
    Ok(())
}

fn root(input: &Value) -> Result<u64, String> {
    input["kikoeruRootId"]
        .as_u64()
        .filter(|id| *id > 0)
        .ok_or_else(|| "请选择已连接的 Kikoeru 自建库。".into())
}

async fn probe(server: &Client) -> Result<(Vec<String>, bool), String> {
    let (folders, watcher) = server.targets().await?;
    if folders.is_empty() {
        return Err("此 Kikoeru 没有可选的本地媒体库。OpenList 远程库不支持同步写入。".into());
    }
    server.tasks().await?;
    Ok((folders, watcher))
}

pub(super) async fn targets(core: &Arc<Core>, input: &Value) -> Result<Value, String> {
    let server = connect(core, root(input)?).await?;
    let (folders, watcher) = probe(&server).await?;
    Ok(json!({"serverUrl":server.base(),"libraries":folders,"watcherEnabled":watcher}))
}

pub(super) async fn configure(core: &Arc<Core>, input: &Value) -> Result<Target, String> {
    let root_id = root(input)?;
    let server = connect(core, root_id).await?;
    let (folders, watcher) = probe(&server).await?;
    let folder = folders
        .into_iter()
        .find(|name| input["rootFolderName"] == *name)
        .ok_or("所选作品根目录不在此 Kikoeru 的本地媒体库中，请重新选择。")?;
    Ok(Target {
        root_id,
        folder,
        scope: server.scope(),
        base: server.base().to_owned(),
        watcher,
    })
}

pub(super) fn status(watcher: bool) -> Value {
    // Only the Kikoeru API has been checked. There is no server-side disk
    // space, outbound connectivity or permissions probe in this protocol.
    json!({"native":true,"watcherEnabled":watcher,"version":"Kikoeru",
        "kikoeruOnline":true,"message":null})
}

pub(super) fn resume(core: &Arc<Core>, target: &Target) {
    jobs::resume(core, target)
}

pub(super) async fn dispatch(
    core: &Arc<Core>,
    target: &Target,
    action: &str,
    input: &Value,
) -> Result<Value, String> {
    match action {
        "status" => {
            let server = client(core, target).await?;
            let (folders, watcher) = probe(&server).await?;
            if !folders.contains(&target.folder) {
                return Err(CHANGED.into());
            }
            Ok(status(watcher))
        }
        "jobs" | "pause" | "retry" => jobs::dispatch(core, target, action, input).await,
        _ => Err("未知的自建库下载请求。".into()),
    }
}

pub(super) async fn preview(
    core: &Arc<Core>,
    target: &Target,
    source: &Value,
) -> Result<Value, String> {
    client(core, target).await?;
    source::preview(core, source).await
}

pub(super) async fn submit(
    core: &Arc<Core>,
    target: &Target,
    input: &Value,
) -> Result<Value, String> {
    let source = json!({"workId":input["workId"],"sourceUrl":input["sourceUrl"]});
    let selection = source::prepare(core, &source, input).await?;
    ensure_current(core, target).await?;
    jobs::submit(core, target, &source, selection).await
}

pub(super) async fn inventory(
    core: &Arc<Core>,
    target: &Target,
    work: &str,
    browsing: Option<u64>,
) -> Result<Value, String> {
    // The playback shortcut belongs to the library being browsed. The
    // download button, its job and duplicate checks belong to the target.
    let (hint, job, indexed) = tokio::join!(
        async {
            match browsing {
                Some(id) => catalog::lookup(core, work, None, Some(id))
                    .await
                    .ok()
                    .map(|v| v["kikoeru"].clone()),
                None => None,
            }
        },
        jobs::find(core, target, work),
        async { client(core, target).await?.contains(work).await }
    );
    let mut result = json!({"workId":work,"job":job?,"inLibrary":null,
        "destination":target.folder,"message":null,"indexed":null,"state":"unknown"});
    if let Some(hint) = hint {
        result["kikoeru"] = hint;
    }
    match indexed {
        Ok(present) => {
            result["indexed"] = json!(present);
            result["state"] = json!(if present { "exists" } else { "missing" });
        }
        Err(error) => result["message"] = json!(error),
    }
    Ok(result)
}
