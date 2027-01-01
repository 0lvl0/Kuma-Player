//! The picker can probe a small selection without creating a download job,
//! reserving storage, or replacing the stream URLs of the current queue.
use super::*;
use futures_util::{stream::FuturesUnordered, StreamExt};

#[derive(Default)]
pub(super) struct Check {
    request: u64,
    root: u64,
    stop: CancellationToken,
}

impl Check {
    pub(super) fn cancel_source(&self, root: u64) {
        if self.root == root {
            self.stop.cancel();
        }
    }
}

pub(super) async fn dispatch(core: &Arc<Core>, p: &Value) -> Fallible<Value> {
    let request = p["requestId"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or("无效的查询编号。")?;
    let cancel = p["op"] == "cancelSizes";
    let mut check = Check {
        request,
        ..Default::default()
    };
    let selection = if cancel {
        None
    } else {
        Some(selection(p, false, 64)?)
    };
    let stop = check.stop.clone();
    {
        // Tauri may deliver a cancellation before its matching request.
        let mut active = lock(&core.offline.sizes)?;
        if request < active.request || (request == active.request && !cancel) {
            return Ok(json!([]));
        }
        check.root = selection.as_ref().map_or(0, |s| s.root);
        active.stop.cancel();
        *active = check;
    }
    let Some(Selection {
        work,
        upstream,
        root,
        wanted,
    }) = selection
    else {
        return Ok(json!([]));
    };
    let scope = kikoeru::queue_scope(core, work)?;
    let mut sizes = vec![];
    let read = async {
        let manifest = kikoeru::dispatch(
            core,
            "kikoeru:getTracks",
            json!({"rootId":root,"workId":upstream,"download":true}),
        );
        // Waiting for the manifest or a free slot must not spend the next
        // file's timeout. Each transfer::size bounds its own requests.
        let manifest = tokio::time::timeout(Duration::from_secs(10), manifest)
            .await
            .map_err(|_| "查询文件目录超时。")??;
        let plan = plan(manifest, &wanted, &[], &HashSet::new())?;
        let mut checks = FuturesUnordered::new();
        for file in &plan.files {
            if checks.len() == 4 {
                sizes.extend(checks.next().await.flatten());
            }
            checks.push(estimate(core, &scope, file));
        }
        while let Some(size) = checks.next().await {
            sizes.extend(size);
        }
        Fallible::Ok(())
    };
    tokio::select! {
        biased;
        _ = stop.cancelled() => return Ok(json!([])),
        result = read => result?,
    }
    if kikoeru::queue_scope(core, work)? != scope {
        return Ok(json!([]));
    }
    Ok(Value::Array(sizes))
}

async fn estimate(core: &Arc<Core>, scope: &str, file: &Value) -> Option<Value> {
    let bytes = transfer::size(core, scope, file).await?;
    Some(json!({"relativePath":file["relativePath"],"id":file["id"],"sizeBytes":bytes}))
}
