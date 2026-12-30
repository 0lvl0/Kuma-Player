//! A WebView often opens a 2-byte probe, the full file and a second range
//! nearly simultaneously. Feed them from one bounded download. A reader can
//! leave early without cancelling another reader or publishing a partial block.
use super::{cache::Block, *};
use axum::body::Bytes;
use std::{io, sync::Mutex, time::Duration};
use tokio::{
    sync::{watch, OwnedSemaphorePermit, Semaphore},
    time::sleep,
};

#[cfg(test)]
mod tests;

pub(super) type Key = (String, u64, u64);
const HANDOFF: Duration = Duration::from_millis(400);
const TRANSFERS: usize = if cfg!(any(target_os = "ios", target_os = "android")) {
    4
} else {
    12
};

// Probe handoffs are opportunistic. Skip the wait for an abandoned transfer
// when a playback request needs the slot or the OS asks us to release memory.
// Never stop a transfer that still has a subscriber.
async fn handoff(reclaim: &watch::Receiver<()>, source: &Remote) {
    let mut signal = reclaim.clone();
    // An active decoder can probe and reopen too. Once its route is
    // retired, no new reader can arrive through that route. Skip the
    // grace period even if retirement happened while waiting.
    let retired = async {
        if let Some(mut stop) = source.native_stop.clone() {
            let _ = stop.changed().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    tokio::select! {
        _ = retired => {}
        _ = signal.changed() => {}
        _ = sleep(HANDOFF) => {}
    }
}

// Reopened WebKit requests can arrive before the upstream headers. Only an
// exact match (account, track, block and cache generation) can inherit this
// in-flight read. Unrelated requests never share a network lock.
#[derive(Default)]
pub(super) struct Gate {
    pub lock: Arc<tokio::sync::Mutex<()>>,
    pub readers: watch::Sender<()>,
}

impl Gate {
    pub async fn abandoned(&self, reclaim: watch::Receiver<()>, source: &Remote) {
        loop {
            self.readers.closed().await;
            handoff(&reclaim, source).await;
            if self.readers.receiver_count() == 0 {
                return;
            }
        }
    }
}

pub(super) struct Downloads {
    pub backoff: backoff::Backoff,
    gates: Mutex<HashMap<Key, Weak<Gate>>>,
    active: Mutex<HashMap<Key, (Block, watch::Sender<Progress>)>>,
    permits: Arc<Semaphore>,
    reclaim: watch::Sender<()>,
}

pub(super) struct Reservation {
    _permit: OwnedSemaphorePermit,
    pub speculative: bool,
    pub reclaim: watch::Receiver<()>,
}

impl Default for Downloads {
    fn default() -> Self {
        Self {
            backoff: Default::default(),
            gates: Default::default(),
            active: Mutex::new(HashMap::new()),
            permits: Arc::new(Semaphore::new(TRANSFERS)),
            reclaim: Default::default(),
        }
    }
}

enum Progress {
    Receiving(Vec<u8>),
    Committing(usize),
    Ready(Bytes),
}

// A tiny probe or a stalled body should not reserve an entire 2 MiB block.
// Cap speculative growth at 256 KiB. A weak link pausing just after
// 512 KiB must not pin the entire 2 MiB for each outstanding read.
fn append(data: &mut Vec<u8>, bytes: &[u8], length: usize) {
    let needed = data.len() + bytes.len();
    if needed > data.capacity() {
        let growth = data.capacity().clamp(32 * 1024, 256 * 1024);
        let target = (data.capacity() + growth).max(needed).min(length);
        data.reserve_exact(target - data.len());
    }
    data.extend_from_slice(bytes);
}

pub(super) struct Reader {
    pub header: Block,
    data: Option<watch::Receiver<Progress>>,
    // Only the single prefetch reader owns this marker. A listener can join
    // the same body and outlive the warm-up that started the download.
    _warm: Option<Arc<()>>,
}

fn interrupted() -> io::Error {
    io::Error::new(io::ErrorKind::UnexpectedEof, "媒体分段传输中断")
}

impl Reader {
    pub fn cached(header: Block) -> Self {
        Self {
            header,
            data: None,
            _warm: None,
        }
    }

    pub async fn complete(mut self) -> Option<Block> {
        if let Some(mut rx) = self.data {
            loop {
                if let Progress::Ready(bytes) = &*rx.borrow_and_update() {
                    self.header.bytes = bytes.clone();
                    break;
                }
                rx.changed().await.ok()?;
            }
        }
        Some(self.header)
    }

    pub async fn read(&mut self, from: usize, end: usize) -> io::Result<Bytes> {
        let Some(rx) = &mut self.data else {
            return self
                .header
                .bytes
                .get(from..end)
                .map(|_| self.header.bytes.slice(from..end))
                .ok_or_else(interrupted);
        };
        loop {
            match &*rx.borrow_and_update() {
                Progress::Ready(bytes) => return Ok(bytes.slice(from..end)),
                Progress::Receiving(data) if data.len() > from => {
                    return Ok(Bytes::copy_from_slice(&data[from..end.min(data.len())]))
                }
                _ => {}
            }
            rx.changed().await.map_err(|_| interrupted())?;
        }
    }
}

impl Downloads {
    pub(super) fn stats(&self) -> (usize, usize, usize, usize) {
        let active = self
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let reserved = active
            .values()
            .map(|(_, tx)| match &*tx.borrow() {
                Progress::Receiving(bytes) => bytes.capacity(),
                Progress::Committing(capacity) => *capacity,
                Progress::Ready(bytes) => bytes.len(),
            })
            .sum();
        (
            active.len(),
            reserved,
            TRANSFERS - self.permits.available_permits(),
            TRANSFERS,
        )
    }

    pub(super) fn reclaim_idle(&self) {
        self.reclaim.send_replace(());
    }

    pub fn gate(&self, key: &Key) -> Arc<Gate> {
        let mut gates = self
            .gates
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(active) = gates.get(key).and_then(Weak::upgrade) {
            return active;
        }
        gates.retain(|_, gate| gate.strong_count() > 0);
        let gate = Arc::new(Gate::default());
        gates.insert(key.clone(), Arc::downgrade(&gate));
        gate
    }

    pub fn is_active(&self, key: &Key) -> bool {
        self.active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(key)
    }

    pub fn current(&self, key: &Key) -> Option<Reader> {
        let active = self
            .active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (header, progress) = active.get(key)?;
        Some(Reader {
            header: header.clone(),
            data: Some(progress.subscribe()),
            _warm: None,
        })
    }

    pub async fn reserve(&self) -> Reservation {
        if self.permits.available_permits() == 0 {
            self.reclaim_idle();
        }
        let permit = self
            .permits
            .clone()
            .acquire_owned()
            .await
            .expect("private semaphore");
        Reservation {
            _permit: permit,
            speculative: false,
            reclaim: self.reclaim.subscribe(),
        }
    }

    pub fn try_reserve(&self) -> Option<Reservation> {
        // Never queue a speculative request; keep capacity for a real seek.
        if self.permits.available_permits() < 2 {
            return None;
        }
        Some(Reservation {
            _permit: self.permits.clone().try_acquire_owned().ok()?,
            speculative: true,
            reclaim: self.reclaim.subscribe(),
        })
    }

    async fn abandoned(
        &self,
        key: &Key,
        progress: &watch::Sender<Progress>,
        permit: &Reservation,
        source: &Remote,
    ) {
        loop {
            progress.closed().await;
            if !permit.speculative {
                // WebKit's first two-byte probe may close before it issues
                // the real read. Allow reuse without retaining a stalled 2 MiB
                // block for the full network timeout after a skip or seek.
                handoff(&permit.reclaim, source).await;
            }
            let mut active = self
                .active
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if progress.receiver_count() == 0 {
                active.remove(key);
                return;
            }
        }
    }

    pub fn begin(
        &self,
        core: Arc<Core>,
        source: Remote,
        key: Key,
        mut header: Block,
        mut upstream: reqwest::Response,
        permit: Reservation,
    ) -> Reader {
        let length = (header.total - key.1 * cache::BLOCK).min(cache::BLOCK) as usize;
        let (tx, rx) = watch::channel(Progress::Receiving(Vec::new()));
        let warm = permit.speculative.then(|| Arc::new(()));
        let speculative = warm.as_ref().map(Arc::downgrade);
        let reader = Reader {
            header: header.clone(),
            data: Some(rx),
            _warm: warm,
        };
        self.active
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(key.clone(), (header.clone(), tx.clone()));
        tokio::spawn(async move {
            let downloads = &core.media.downloads;
            // Keep the last chunk private until length, validator and account
            // checks pass. A failed disk write must not interrupt playback.
            let receive = async {
                let mut received = 0;
                loop {
                    match stream::chunk(&core, &source, &mut upstream).await? {
                        Some(bytes) if received + bytes.len() <= length => {
                            received += bytes.len();
                            tx.send_if_modified(|v| {
                                if let Progress::Receiving(data) = v {
                                    append(data, &bytes, length);
                                    // Leave at least one byte until the commit below.
                                    if received == length {
                                        let complete = std::mem::take(data);
                                        *v = Progress::Committing(complete.capacity());
                                        header.bytes = complete.into();
                                    }
                                }
                                received < length
                            });
                        }
                        None if received == length => return Ok(()),
                        _ => return Err(StatusCode::BAD_GATEWAY),
                    }
                }
            };
            let result = tokio::select! {
                biased;
                _ = downloads.abandoned(&key, &tx, &permit, &source) => return,
                result = receive => result,
            };
            if let Err(status) = result {
                let warm_readers = speculative.as_ref().map_or(0, Weak::strong_count);
                if tx.receiver_count() > warm_readers {
                    if source.cache && source.mime.is_some() {
                        downloads.backoff.observe(&key, None, status);
                    }
                    core.record_media_failure(true, status.as_u16());
                }
            } else if header.bytes.len() == length && source.active(&core).await {
                // Headers alone don't prove a successful retry. Clear the
                // failure only when the complete, authorized body arrived.
                if !permit.speculative && source.cache && source.mime.is_some() {
                    downloads.backoff.observe(&key, None, StatusCode::OK);
                }
                if core
                    .media
                    .cache
                    .commit(
                        key.0.clone(),
                        key.1,
                        header.clone(),
                        key.2,
                        limit(&core),
                        permit.speculative,
                    )
                    .await
                    .unwrap_or(false)
                {
                    core.emit(CHANGED, Value::Null);
                }
                tx.send_replace(Progress::Ready(header.bytes));
            }
            downloads
                .active
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&key);
            drop(permit);
        });
        reader
    }
}
