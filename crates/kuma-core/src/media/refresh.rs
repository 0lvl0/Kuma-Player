//! Coalesce checks across list cards, player and gallery. Only a scoped
//! digest is sent to the WebView. URLs and authentication stay in the host.
use super::*;
use services::covers;
use std::{
    collections::VecDeque,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;

const RECHECK: Duration = Duration::from_secs(90);
const LIMIT: usize = 512;

pub(super) struct Updates {
    // None means queued or in flight. Drop completed checks before new work.
    checks: Mutex<HashMap<String, (u64, Option<Instant>)>>,
    permits: Semaphore,
    // A legacy upgrade must leave room for an uncached visible comic
    // even on mobile, where the image decoder has just two slots.
    comic: Arc<Semaphore>,
    transfers: Mutex<VecDeque<Transfer>>,
}

// One use only. When a host read has to fall back to the WebView, hand
// the already-open response to the next authorized reader of that URL.
struct Transfer {
    key: String,
    epoch: u64,
    ticket: Uuid,
    response: Response,
}

impl Default for Updates {
    fn default() -> Self {
        Self {
            checks: Default::default(),
            permits: Semaphore::new(2),
            comic: Arc::new(Semaphore::new(1)),
            transfers: Default::default(),
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Check {
    pub epoch: u64,
    pub previous: [u8; 32],
}

impl Updates {
    pub fn forward(core: &Arc<Core>, source: &Remote, response: Response, epoch: u64) {
        let Some(updates) = core.media.updates.get() else {
            return;
        };
        let Ok(mut pending) = updates.transfers.lock() else {
            return;
        };
        if covers::generation(core) != epoch {
            return;
        }
        let ticket = Uuid::new_v4();
        pending.retain(|t| t.key != source.key && t.epoch == epoch);
        if pending.len() >= 2 {
            pending.pop_front();
        }
        pending.push_back(Transfer {
            key: source.key.clone(),
            epoch,
            ticket,
            response,
        });
        let weak = Arc::downgrade(core);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            let Some(core) = weak.upgrade() else { return };
            if let Some(updates) = core.media.updates.get() {
                if let Ok(mut pending) = updates.transfers.lock() {
                    pending.retain(|t| t.ticket != ticket);
                }
            }
        });
    }

    pub fn take(&self, key: &str, epoch: u64) -> Option<Response> {
        let mut pending = self.transfers.lock().ok()?;
        let i = pending
            .iter()
            .position(|t| t.epoch == epoch && t.key == key)?;
        Some(pending.remove(i)?.response)
    }

    pub fn release(&self) {
        if let Ok(mut pending) = self.transfers.lock() {
            pending.clear();
        }
    }

    fn reserve(&self, key: &str, epoch: u64, pending: bool) -> bool {
        let mut checks = self
            .checks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((generation, until)) = checks.get(key) {
            if *generation == epoch && until.is_none_or(|at| at > Instant::now()) {
                return false;
            }
        }
        if checks.len() >= LIMIT {
            checks
                .retain(|_, (g, until)| *g == epoch && until.is_none_or(|at| at > Instant::now()));
        }
        if checks.len() >= LIMIT {
            let oldest = checks
                .iter()
                .filter_map(|(id, (_, t))| t.map(|at| (id, at)))
                .min_by_key(|(_, at)| *at)
                .map(|(id, _)| id.clone());
            let Some(oldest) = oldest else {
                return false;
            };
            checks.remove(&oldest);
        }
        checks.insert(
            key.into(),
            (epoch, (!pending).then(|| Instant::now() + RECHECK)),
        );
        true
    }

    pub fn fetched(&self, key: &str, epoch: u64) {
        self.reserve(key, epoch, false);
    }

    pub fn queue_comic(&self, core: &Arc<Core>, source: &Remote, epoch: u64) {
        if !self.reserve(&source.key, epoch, true) {
            return;
        }
        let weak = Arc::downgrade(core);
        let slot = self.comic.clone();
        let source = source.clone();
        tokio::spawn(async move {
            let Ok(_slot) = slot.acquire().await else {
                return;
            };
            let Some(core) = weak.upgrade() else { return };
            let Some(updates) = core.media.updates.get() else {
                return;
            };
            let success = async {
                if covers::generation(&core) != epoch {
                    return None;
                }
                let token = source.token(&core).await.ok()?;
                let image = covers::load_comic(
                    &core,
                    &source.url,
                    token.as_deref(),
                    &source.scope,
                    Some(epoch),
                )
                .await
                .ok()?;
                if !source.active(&core).await || covers::generation(&core) != epoch {
                    return None;
                }
                let change = match image {
                    Some(_) => json!(source.key),
                    None => json!({ "removed": source.key }),
                };
                core.emit("mediaCache:imageChanged", change);
                Some(())
            }
            .await
            .is_some();
            updates.finish(&source.key, epoch, success);
        });
    }

    pub fn queue(&self, core: &Arc<Core>, source: &Remote, bytes: &[u8], epoch: u64) {
        if !self.reserve(&source.key, epoch, true) {
            return;
        }
        let check = Check {
            epoch,
            previous: Sha256::digest(bytes).into(),
        };
        let weak = Arc::downgrade(core);
        let source = source.clone();
        tokio::spawn(async move {
            let Some(core) = weak.upgrade() else { return };
            let Some(updates) = core.media.updates.get() else {
                return;
            };
            let Ok(_slot) = updates.permits.acquire().await else {
                return;
            };
            if covers::generation(&core) != epoch {
                return;
            }
            let result =
                preview::serve_inner(core.clone(), source.clone(), false, Some(check)).await;
            let success = result.as_ref().is_ok_and(|r| r.status() == StatusCode::OK);
            // A server can change a cached resource to no-store or a large
            // stream. Do not persist it or issue a second GET just to show it.
            if let Ok(reply) = result {
                if success
                    && reply.extensions().get::<stream::FromServer>().is_some()
                    && !reply.headers().contains_key(header::CONTENT_RANGE)
                    && source.active(&core).await
                    && covers::generation(&core) == epoch
                {
                    let id = Sha256::digest(format!("cover:conditional:v1:{}", source.key)).into();
                    covers::discard(&core, id, epoch).await;
                    Self::forward(&core, &source, reply, epoch);
                    core.emit("mediaCache:imageChanged", json!(source.key));
                }
            }
            updates.finish(&source.key, epoch, success);
        });
    }

    fn finish(&self, key: &str, epoch: u64, success: bool) {
        let mut checks = self
            .checks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((g, until)) = checks.get_mut(key) {
            if *g == epoch {
                *until = Some(
                    Instant::now()
                        + if success {
                            RECHECK
                        } else {
                            Duration::from_secs(8)
                        },
                );
            }
        }
    }
}
