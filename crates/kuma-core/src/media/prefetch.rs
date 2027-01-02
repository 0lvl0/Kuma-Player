//! At most one upcoming track, borrowing only idle transfer capacity. The
//! current listener stays independent once it has joined a shared download.
use super::{cache::FirstBlock, stream::Piece, *};
use std::{sync::Mutex, time::Duration};
use tokio::sync::oneshot;

#[derive(Default)]
pub(super) struct Slot(Mutex<Requests>);

#[derive(Default)]
struct Requests {
    revision: u64,
    active: Option<Job>,
    may_prefetch: Option<fn() -> bool>,
}

struct Job {
    key: String,
    cancel: oneshot::Sender<()>,
}

impl Core {
    /// Install the mobile host's atomic network check before accepting commands.
    /// This callback runs under the prefetch lock and must not call back into Core.
    pub fn set_prefetch_policy(&self, may_prefetch: fn() -> bool) {
        self.media.prefetch.state().may_prefetch = Some(may_prefetch);
    }
}

impl Slot {
    fn state(&self) -> std::sync::MutexGuard<'_, Requests> {
        self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn begin(&self) -> Option<u64> {
        let mut state = self.state();
        // The queue can schedule a job just before a network change.
        if state.may_prefetch.is_some_and(|allowed| !allowed()) {
            return None;
        }
        state.revision = state.revision.wrapping_add(1);
        Some(state.revision)
    }

    pub(super) fn is_active(&self) -> bool {
        self.state()
            .active
            .as_ref()
            .is_some_and(|job| !job.cancel.is_closed())
    }

    pub fn cancel(&self) {
        let mut state = self.state();
        state.revision = state.revision.wrapping_add(1);
        state.active.take();
    }

    pub fn yield_to_playback(&self, key: &str) {
        let mut state = self.state();
        if state.active.as_ref().is_some_and(|job| job.key == key) {
            state.active.take();
        }
    }

    fn replace(&self, revision: u64, key: &str) -> Option<oneshot::Receiver<()>> {
        let mut state = self.state();
        // The policy may have changed during the asynchronous grant lookup.
        if state.revision != revision
            || state.may_prefetch.is_some_and(|allowed| !allowed())
            || state
                .active
                .as_ref()
                .is_some_and(|job| job.key == key && !job.cancel.is_closed())
        {
            return None;
        }
        let (cancel, cancelled) = oneshot::channel();
        state.active = Some(Job {
            key: key.into(),
            cancel,
        });
        Some(cancelled)
    }
}

impl Gateway {
    pub(crate) async fn prefetch_audio(
        &self,
        core: &Arc<Core>,
        payload: &Value,
        work_id: Option<&str>,
        expected_scope: Option<&str>,
    ) -> Result<Value, String> {
        if payload.is_null() {
            self.prefetch.cancel();
            return Ok(json!({"status":"cancelled"}));
        }
        let work = work_id.ok_or("缺少作品编号。")?;
        let url = payload["url"].as_str().ok_or("缺少媒体地址。")?;
        let skip = || Ok(json!({"status":"skipped"}));
        if !payload["type"].is_null() && payload["type"] != "audio" {
            return skip();
        }
        // A cancellation or a newer prefetch during a grant lookup wins.
        let Some(revision) = self.prefetch.begin() else {
            return skip();
        };
        let (work, url, payload) = (work.to_owned(), url.to_owned(), payload.clone());
        let expected_scope = expected_scope.map(str::to_owned);
        let Some(source) = core
            .blocking(move |core| {
                let source = match core.media.lookup(&url) {
                    Some(Source::Remote(r)) if r.cache => {
                        if r.scope.starts_with("kikoeru:")
                            && kikoeru::resource_scope(core, &r.url, Some(&work))? != r.scope
                        {
                            return Ok(None);
                        }
                        r
                    }
                    Some(_) => return Ok(None),
                    None => {
                        // Only signed-in catalog grants, scoped to this work. Don't
                        // register a permanent gateway handle just to warm a track.
                        let scope = kikoeru::resource_scope(core, &url, Some(&work))?;
                        Remote::from_track(&url, &scope, true, &payload)
                    }
                };
                if expected_scope
                    .as_ref()
                    .is_some_and(|scope| &source.scope != scope)
                    || !source.active_blocking(core)
                    || (source.scope.starts_with("kikoeru:")
                        && offline::playback_copy(core, &source.scope, &work, &payload).is_some())
                {
                    return Ok(None);
                }
                Ok(Some(source))
            })
            .await?
        else {
            return skip();
        };
        if !source.mime.is_some_and(|mime| mime.starts_with("audio/")) || !source.active(core).await
        {
            return skip();
        }
        let Some(cancelled) = self.prefetch.replace(revision, &source.key) else {
            return skip();
        };
        let status = tokio::select! {
            biased;
            _ = cancelled => "cancelled",
            result = tokio::time::timeout(Duration::from_secs(12), warm(core, &source)) => {
                result.unwrap_or("unavailable")
            }
        };
        Ok(json!({"status":status}))
    }
}

async fn warm(core: &Arc<Core>, source: &Remote) -> &'static str {
    let gateway = &core.media;
    let cache = &gateway.cache;
    let generation = cache.epoch();
    let key = (source.key.clone(), 0, generation);
    let first_block = || cache.first_block(source.key.clone(), limit(core));
    let reader = {
        let gate = gateway.downloads.gate(&key);
        let Ok(_guard) = gate.lock.try_lock() else {
            return "skipped";
        };
        if gateway.downloads.is_active(&key) {
            return "skipped";
        }
        match first_block().await {
            Ok(FirstBlock::Cached) => return "ready",
            Ok(FirstBlock::NoSpace) => return "skipped",
            Err(_) => return "unavailable",
            Ok(FirstBlock::Missing) => {}
        }
        if gateway.downloads.backoff.pending(&key, None).is_some() {
            return "skipped";
        }
        let Some(permit) = gateway.downloads.try_reserve() else {
            return "skipped";
        };
        match stream::request_block(core, source, key, permit).await {
            Ok(Piece::Bytes(reader)) => reader,
            // A server ignoring Range can return the entire file. Drop that
            // response immediately; never spool or bypass for a warm-up.
            Ok(Piece::Plain(r)) if !r.status().is_success() => return "unavailable",
            Ok(_) => return "skipped",
            Err(_) => return "unavailable",
        }
    };
    if reader.complete().await.is_some()
        && cache.epoch() == generation
        && source.active(core).await
        && matches!(first_block().await, Ok(FirstBlock::Cached))
    {
        "ready"
    } else {
        "unavailable"
    }
}

#[cfg(test)]
mod tests;
