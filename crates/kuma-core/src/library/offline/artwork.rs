//! Keep one local, bounded copy of the online work's artwork, independent of
//! gallery attachments and the lifetime of the gateway's display cache.
use super::*;
use crate::services::covers;

pub(super) struct Pending {
    work: String,
    scope: String,
    url: String,
    bytes: Vec<u8>,
}

pub(super) async fn fetch(
    core: &Arc<Core>,
    p: &Value,
    root: u64,
    stable: &str,
    scope: &str,
    cancel: &CancellationToken,
) -> Option<Pending> {
    let work = p["workId"].as_str()?.to_owned();
    let (stable, scope) = (stable.to_owned(), scope.to_owned());
    let handle = p["coverPath"].as_str().map(str::to_owned);
    let number = p["upstreamId"].as_str()?.parse::<u64>().ok();
    let (handle, url) = tokio::task::spawn_blocking({
        let (core, stable, work, scope) =
            (core.clone(), stable.clone(), work.clone(), scope.clone());
        move || {
            // Resolve signed ASMR.ONE links exactly as issued. Never fetch an
            // address or open a filesystem path supplied by the renderer.
            let supplied = handle.as_deref().and_then(|link| core.durable_url(link));
            let db = lock(&core.db).ok()?;
            if catalog::has_artwork(&db, &stable).ok()? {
                return None;
            }
            let (handle, url) = match handle {
                Some(link) => (link, supplied?),
                None => {
                    let (url, owner) = kikoeru::registered_cover(&db, root, number?)?;
                    (core.remote_url(&url, None, &owner, false), url)
                }
            };
            kikoeru::playback_grant(&db, &url, &work, &scope).then_some((handle, url))
        }
    })
    .await
    .ok()??;
    let bytes = tokio::select! {
        biased;
        _ = cancel.cancelled() => return None,
        result = tokio::time::timeout(Duration::from_secs(4), core.read_work_image(&handle)) =>
            result.ok()?.ok()?,
    };
    tokio::task::spawn_blocking(move || {
        let format = image::guess_format(&bytes).ok()?;
        Some(Pending {
            work,
            scope,
            url,
            bytes: covers::thumbnail(bytes, format)?,
        })
    })
    .await
    .ok()?
}

pub(super) async fn publish(
    core: &Arc<Core>,
    stable: &str,
    pending: Option<Pending>,
    cancel: Option<&CancellationToken>,
) -> Fallible<bool> {
    let (stable, cancel) = (stable.to_owned(), cancel.cloned());
    with_catalog(core, move |core, db| {
        if catalog::has_artwork(db, &stable)? {
            return Ok(false);
        }
        let art = pending.ok_or("无法读取作品封面，请稍后重试。")?;
        if cancel.is_some_and(|token| token.is_cancelled())
            || !kikoeru::playback_grant(db, &art.url, &art.work, &art.scope)
        {
            return Err("下载已取消或来源已变更，请重新打开作品。".into());
        }
        catalog::save_artwork(core, db, &stable, &art.bytes)?;
        Ok(true)
    })
    .await
}
