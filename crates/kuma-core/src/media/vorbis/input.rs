//! A bounded, seekable view of the authorized compressed file. Sequential
//! reads reuse the same cache and download readers as playback and prefetch.
//! A cold binary-search seek only needs a small Ogg page window.
use super::*;
use crate::media::{cache::BLOCK, download::Reader, stream, Remote};
use axum::http::{header, Method};
use std::{
    collections::VecDeque,
    fs::File,
    io::{Read, Seek, SeekFrom},
};
use symphonia::core::io::MediaSource;
use tokio::sync::OnceCell;

pub(super) const WINDOW: u64 = 128 * 1024;
const MAX_PROBE: u64 = 4 * 1024 * 1024;
const MAX_WINDOWS: usize = 12;

// Each route is bound to one authorized track. Keep the Ogg footer and a
// short LRU of recent binary-search windows (at most 1.5 MiB altogether).
// Overlapping concurrent reads share a cancellable initialization. No
// partial window survives a cancellation, failed transfer, or decoder swap.
#[derive(Default)]
pub(super) struct Windows {
    identity: OnceLock<(u64, String)>,
    slots: Mutex<VecDeque<Arc<Slot>>>,
}

struct Slot {
    start: u64,
    end: u64,
    generation: u64,
    bytes: OnceCell<Option<Bytes>>,
}

impl Windows {
    #[cfg(test)]
    pub(super) fn has_shared_probe(&self) -> bool {
        // One reference is the LRU, the other two are concurrent readers.
        self.slots
            .lock()
            .unwrap()
            .iter()
            .any(|slot| Arc::strong_count(slot) >= 3)
    }

    // Discard idle binary-search probes. Preserve shared initializations
    // and the footer needed to resume a seek without a network round trip.
    pub(super) fn trim(&self) {
        let total = self.identity.get().map(|(total, _)| *total);
        if let Ok(mut slots) = self.slots.lock() {
            slots.retain(|slot| Some(slot.end) == total || Arc::strong_count(slot) > 1);
        }
    }

    fn verify(&self, reader: &Reader) -> Outcome<()> {
        let header = &reader.header;
        let (total, tag) = self
            .identity
            .get_or_init(|| (header.total, header.tag.clone()));
        if *total != header.total || *tag != header.tag {
            return Err(NETWORK);
        }
        Ok(())
    }

    fn slot(&self, start: u64, total: u64, generation: u64) -> Outcome<Arc<Slot>> {
        let mut slots = self.slots.lock().map_err(|_| NETWORK)?;
        slots.retain(|s| s.generation == generation);
        let mut end = total.min(start + WINDOW);
        let slot = if let Some(i) = slots.iter().position(|s| (s.start..s.end).contains(&start)) {
            slots.remove(i).unwrap()
        } else {
            // A previously loaded tail can satisfy the remainder of a seek.
            for slot in slots.iter().filter(|s| s.start > start) {
                end = end.min(slot.start);
            }
            if slots.len() == MAX_WINDOWS {
                let oldest = slots.iter().position(|s| s.end != total).unwrap_or(0);
                slots.remove(oldest);
            }
            Arc::new(Slot {
                start,
                end,
                generation,
                bytes: OnceCell::new(),
            })
        };
        slots.push_back(slot.clone());
        Ok(slot)
    }
}

pub(super) fn authorize(core: &Core, source: &Source, session: &Session) -> Outcome<()> {
    let work = session.work.as_deref();
    let allowed = match source {
        Source::Local(path) => {
            let work = work.ok_or(DENIED)?;
            let relative = session.relative.as_deref().ok_or(DENIED)?;
            let owned = core.db.lock().is_ok_and(|db| {
                crate::media::native::local_grant(
                    &db,
                    work,
                    &path.to_string_lossy(),
                    false,
                    "audio",
                    relative,
                )
            });
            owned && crate::library::is_bound_path(path)
        }
        Source::Remote(remote) if remote.cache && remote.scope.starts_with("kikoeru:") => work
            .is_some_and(|id| {
                core.db.lock().is_ok_and(|db| {
                    crate::kikoeru::playback_grant(&db, &remote.url, id, &remote.scope)
                })
            }),
        Source::Remote(remote) => remote.cache && remote.active_blocking(core),
        _ => false,
    };
    allowed.then_some(()).ok_or(DENIED)
}

enum SourceFile {
    Local(File),
    Online(Box<Online>),
}

pub(super) struct Input {
    task: Arc<Task>,
    file: SourceFile,
    pos: u64,
    total: u64,
    probing: u64,
    prefix: u64,
    omitted: u64,
}

impl Input {
    pub(super) fn open(task: &Arc<Task>, core: Arc<Core>, source: Source) -> Outcome<Self> {
        let (file, total) = match source {
            Source::Local(path) => {
                let file = File::open(path).map_err(|_| DENIED)?;
                let meta = file.metadata().map_err(|_| DENIED)?;
                if !meta.is_file() {
                    return Err(DENIED);
                }
                (SourceFile::Local(file), meta.len())
            }
            Source::Remote(remote) => {
                let generation = core.media.cache.epoch();
                let reader = task.wait(block(task, &core, &remote, 0, generation))?;
                task.session.windows.verify(&reader)?;
                let total = reader.header.total;
                let online = Online {
                    core,
                    remote,
                    generation,
                    part: 0,
                    reader,
                    probe: None,
                };
                (SourceFile::Online(Box::new(online)), total)
            }
            _ => return Err(DENIED),
        };
        if total < 58 {
            return Err(CORRUPT);
        }
        if total > u32::MAX as u64 {
            return Err(UNSUPPORTED);
        }
        Ok(Self {
            task: task.clone(),
            file,
            pos: 0,
            total,
            probing: 0,
            prefix: 0,
            omitted: 0,
        })
    }

    pub(super) fn online(&self) -> bool {
        matches!(self.file, SourceFile::Online(_))
    }

    // Present the original Vorbis setup pages followed by an intact page
    // just before the target. Granules and checksums remain unchanged.
    pub(super) fn begin_at(&mut self, prefix: u64, first_page: u64) {
        debug_assert!(self.online() && prefix < first_page && first_page < self.total);
        self.prefix = prefix;
        self.omitted = first_page - prefix;
    }

    fn read_some(&mut self, dst: &mut [u8]) -> Outcome<usize> {
        self.task.check()?;
        if dst.is_empty() || self.pos == self.total - self.omitted {
            return Ok(0);
        }
        let (physical, limit) = if self.pos < self.prefix {
            (self.pos, self.prefix)
        } else {
            (self.pos + self.omitted, self.total)
        };
        let len = (limit - physical).min(dst.len() as u64) as usize;
        let dst = &mut dst[..len];
        let positioning = self.task.positioning.load(Ordering::Relaxed);
        if positioning && self.probing >= MAX_PROBE {
            return Err(UNSUPPORTED);
        }
        let n = match &mut self.file {
            SourceFile::Local(file) => file.read(dst).map_err(|_| CORRUPT)?,
            SourceFile::Online(file) => {
                let bytes =
                    self.task
                        .wait(file.read(physical, dst.len(), positioning, &self.task))?;
                dst[..bytes.len()].copy_from_slice(&bytes);
                bytes.len()
            }
        };
        self.pos += n as u64;
        if positioning {
            self.probing += n as u64;
        }
        Ok(n)
    }
}

impl MediaSource for Input {
    fn is_seekable(&self) -> bool {
        true
    }
    fn byte_len(&self) -> Option<u64> {
        Some(self.total - self.omitted)
    }
}

impl Read for Input {
    fn read(&mut self, dst: &mut [u8]) -> io::Result<usize> {
        self.read_some(dst).map_err(|status| {
            self.task
                .input_error
                .store(status.as_u16(), Ordering::Relaxed);
            io::Error::other("读取音频失败")
        })
    }
}

impl Seek for Input {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        self.pos = match to {
            SeekFrom::Start(pos) => Some(pos),
            SeekFrom::Current(n) => self.pos.checked_add_signed(n),
            SeekFrom::End(n) => (self.total - self.omitted).checked_add_signed(n),
        }
        .filter(|n| *n <= self.total - self.omitted)
        .ok_or(io::ErrorKind::InvalidInput)?;
        if let SourceFile::Local(file) = &mut self.file {
            file.seek(SeekFrom::Start(self.pos))?;
        }
        Ok(self.pos)
    }
}

struct Online {
    core: Arc<Core>,
    remote: Remote,
    generation: u64,
    part: u64,
    reader: Reader,
    probe: Option<(u64, Bytes)>,
}

fn upstream(status: StatusCode) -> StatusCode {
    match status {
        StatusCode::UNAUTHORIZED | DENIED => DENIED,
        StatusCode::OK | StatusCode::RANGE_NOT_SATISFIABLE => UNSUPPORTED,
        UNSUPPORTED | CORRUPT | StatusCode::GATEWAY_TIMEOUT => status,
        _ => NETWORK,
    }
}

impl Task {
    fn server_error(&self, status: StatusCode, shared: bool) -> StatusCode {
        // A rejected compressed range cannot be relayed as a rejected WAV
        // range. The decoder must fall back on that server instead.
        if (status.is_client_error() || status.is_server_error())
            && status != StatusCode::RANGE_NOT_SATISFIABLE
        {
            let _ = self.server_failure.set((status, shared));
        }
        upstream(status)
    }
}

async fn block(
    task: &Task,
    core: &Arc<Core>,
    remote: &Remote,
    part: u64,
    generation: u64,
) -> Outcome<Reader> {
    match stream::piece(core, remote, part, generation, None)
        .await
        .map_err(upstream)?
    {
        stream::Piece::Bytes(reader) => Ok(reader),
        stream::Piece::Plain(response) => Err(task.server_error(response.status(), false)),
        stream::Piece::SharedFailure(status) => Err(task.server_error(status, true)),
        stream::Piece::NonstandardRange => Err(UNSUPPORTED),
    }
}

impl Online {
    fn window(&self, pos: u64, len: usize) -> Option<Bytes> {
        let (start, bytes) = self.probe.as_ref()?;
        let offset = pos.checked_sub(*start)? as usize;
        (offset < bytes.len()).then(|| bytes.slice(offset..(offset + len).min(bytes.len())))
    }

    async fn read(
        &mut self,
        pos: u64,
        len: usize,
        positioning: bool,
        task: &Task,
    ) -> Outcome<Bytes> {
        if let Some(bytes) = self.window(pos, len) {
            return Ok(bytes);
        }
        let part = pos / BLOCK;
        let offset = pos % BLOCK;
        let total = self.reader.header.total;
        let continuing = self
            .probe
            .as_ref()
            .is_some_and(|(start, bytes)| *start + bytes.len() as u64 == pos);
        if ((positioning && pos >= WINDOW) || (continuing && offset >= WINDOW))
            && (part != self.part || self.reader.header.bytes.is_empty())
        {
            // Probe outside the cached prefix without pulling a 2 MiB block
            // for each step of the Ogg reader's binary search.
            if let Some(hit) = self
                .core
                .media
                .cache
                .get(self.remote.key.clone(), part)
                .await
            {
                self.select(part, Reader::cached(hit)).await?;
            } else {
                let slot = task.session.windows.slot(pos, total, self.generation)?;
                let data = self.window_bytes(task, &slot).await?;
                if !self.remote.active(&self.core).await {
                    return Err(DENIED);
                }
                if let Some(bytes) = data {
                    self.probe = Some((slot.start, bytes.clone()));
                    return self.window(pos, len).ok_or(NETWORK);
                }
            }
        }
        if self.part != part {
            let reader = block(task, &self.core, &self.remote, part, self.generation).await?;
            self.select(part, reader).await?;
        }
        let end = BLOCK.min(total - part * BLOCK).min(offset + len as u64);
        self.reader
            .read(offset as usize, end as usize)
            .await
            .map_err(|_| NETWORK)
    }

    async fn select(&mut self, part: u64, reader: Reader) -> Outcome<()> {
        if !self.remote.active(&self.core).await {
            return Err(DENIED);
        }
        if reader.header.total != self.reader.header.total
            || reader.header.tag != self.reader.header.tag
        {
            return Err(NETWORK);
        }
        self.reader = reader;
        self.part = part;
        Ok(())
    }

    async fn window_bytes<'a>(&self, task: &Task, slot: &'a Slot) -> Outcome<&'a Option<Bytes>> {
        if let Some(hit) = slot.bytes.get() {
            return Ok(hit);
        }
        let backoff = &self.core.media.downloads.backoff;
        let key = (self.remote.key.clone(), slot.start / BLOCK, slot.generation);
        let span = Some((slot.start, slot.end - 1));
        // A later probe can retry after the cooldown. Never hold a network
        // permit or block a cache hit while waiting.
        if let Some((until, _)) = backoff.pending(&key, span) {
            tokio::time::sleep_until(until).await;
        }
        slot.bytes
            .get_or_try_init(|| async {
                // OnceCell retries initialization immediately on error. A peer
                // already waiting for this range should share its HTTP failure.
                if let Some((_, status)) = backoff.pending(&key, span) {
                    return Err(task.server_error(status, true));
                }
                let result = self.fetch_window(task, slot.start, slot.end).await;
                if let Some((status, _)) = task.server_failure.get() {
                    backoff.observe(&key, span, *status);
                } else if result.is_ok() {
                    backoff.observe(&key, span, StatusCode::PARTIAL_CONTENT);
                }
                result
            })
            .await
    }

    async fn fetch_window(
        &self,
        task: &Task,
        start: u64,
        exclusive_end: u64,
    ) -> Outcome<Option<Bytes>> {
        let total = self.reader.header.total;
        let end = exclusive_end - 1;
        let range = format!("bytes={start}-{end}");
        let _permit = self.core.media.downloads.reserve().await;
        let mut response = stream::fetch(&self.core, &self.remote, Some(&range), Method::GET)
            .await
            .map_err(upstream)?;
        if response.status() == StatusCode::OK && total <= BLOCK {
            return Ok(None);
        }
        if response.status() != StatusCode::PARTIAL_CONTENT {
            return Err(task.server_error(response.status(), false));
        }
        let expected = format!("bytes {start}-{end}/{total}");
        let field = |name| response.headers().get(name).and_then(|h| h.to_str().ok());
        let tag = field(header::ETAG)
            .or_else(|| field(header::LAST_MODIFIED))
            .unwrap_or_default();
        if field(header::CONTENT_RANGE) != Some(expected.as_str()) || tag != self.reader.header.tag
        {
            return Err(NETWORK);
        }
        let needed = (end + 1 - start) as usize;
        let mut bytes = Vec::with_capacity(needed);
        while bytes.len() < needed {
            let chunk = stream::chunk(&self.core, &self.remote, &mut response)
                .await?
                .ok_or(NETWORK)?;
            if chunk.len() > needed - bytes.len() {
                return Err(NETWORK);
            }
            bytes.extend_from_slice(&chunk);
        }
        if !self.remote.active(&self.core).await {
            return Err(DENIED);
        }
        Ok(Some(bytes.into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::cache::Block;

    #[tokio::test]
    async fn pressure_releases_unused_seek_windows_but_preserves_footer_and_shared_work() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().into()).unwrap();
        core.start_media().await.unwrap();
        let (route, _lease) = core.native_route("track.ogg", Some("fixture"), true, &Value::Null);
        let Some(Source::Native(resource, _)) = core.media.lookup(&route) else {
            unreachable!()
        };
        let session = resource.vorbis.unwrap();
        let windows = &session.windows;
        let total = MAX_WINDOWS as u64 * WINDOW;
        windows.identity.set((total, "one".into())).unwrap();
        for i in 0..MAX_WINDOWS as u64 {
            let slot = windows.slot(i * WINDOW, total, 0).unwrap();
            slot.bytes
                .set(Some(Bytes::from(vec![42; WINDOW as usize])))
                .unwrap();
        }
        let occupied = || windows.slots.lock().unwrap().len() as u64 * WINDOW;
        let before = occupied();
        let shared = windows.slot(WINDOW, total, 0).unwrap();
        core.handle_memory_pressure();
        assert!(Arc::ptr_eq(
            &shared,
            &windows.slot(WINDOW, total, 0).unwrap()
        ));
        drop(shared);
        core.handle_memory_pressure();
        let after = occupied();
        eprintln!("idle Ogg window bytes under pressure: {before} -> {after}");
        assert_eq!(after, WINDOW);
        assert!(windows
            .slot(total - 2, total, 0)
            .unwrap()
            .bytes
            .initialized());
        assert_eq!(windows.identity.get().unwrap().1, "one");
    }

    #[test]
    fn probe_windows_pin_the_footer_bound_storage_and_never_mix_versions() {
        let windows = Windows::default();
        let total = 40 * WINDOW;
        let reader = |total: u64, tag: &str| {
            Reader::cached(Block {
                total,
                tag: tag.to_owned(),
                mime: "audio/ogg".to_owned(),
                bytes: Bytes::new(),
            })
        };
        assert!(windows.verify(&reader(total, "one")).is_ok());
        assert_eq!(windows.verify(&reader(total, "two")), Err(NETWORK));
        assert_eq!(windows.verify(&reader(total + 1, "one")), Err(NETWORK));
        let tail = windows.slot(total - 65536, total, 1).unwrap();
        let first = windows.slot(0, total, 1).unwrap();
        for i in 1..38 {
            let slot = windows.slot(i * WINDOW, total, 1).unwrap();
            assert!(slot.end - slot.start <= WINDOW);
            let same = windows.slot(i * WINDOW + 9, total, 1).unwrap();
            assert!(Arc::ptr_eq(&slot, &same));
        }
        assert_eq!(windows.slots.lock().unwrap().len(), MAX_WINDOWS);
        assert!(!Arc::ptr_eq(&first, &windows.slot(0, total, 1).unwrap()));
        assert!(Arc::ptr_eq(
            &tail,
            &windows.slot(total - 2, total, 1).unwrap()
        ));
        assert!(!Arc::ptr_eq(
            &tail,
            &windows.slot(total - 2, total, 2).unwrap()
        ));
        assert_eq!(windows.slots.lock().unwrap().len(), 1);
    }
}
