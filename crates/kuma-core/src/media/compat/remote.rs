//! Give the Matroska demuxer a seekable view over the same validated range
//! cache used for playback. For servers that ignore Range, spool once to an unlinked file.
use super::super::{
    cache::{Block, BLOCK},
    matroska, stream, Method, Remote,
};
use super::*;
use std::{
    io::{self, Read, Seek, SeekFrom},
    sync::Weak,
};

struct Source {
    core: Arc<Core>,
    remote: Remote,
    block: Block,
    part: u64,
    pos: u64,
    generation: u64,
    live: Weak<()>,
}

impl Seek for Source {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        self.pos = match to {
            SeekFrom::Start(p) => Some(p),
            SeekFrom::End(n) => self.block.total.checked_add_signed(n),
            SeekFrom::Current(n) => self.pos.checked_add_signed(n),
        }
        .filter(|n| *n <= self.block.total)
        .ok_or(io::ErrorKind::InvalidInput)?;
        Ok(self.pos)
    }
}

impl Read for Source {
    fn read(&mut self, dest: &mut [u8]) -> io::Result<usize> {
        if self.pos == self.block.total || dest.is_empty() {
            return Ok(0);
        }
        if self.live.upgrade().is_none() {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        let part = self.pos / BLOCK;
        if part != self.part {
            // Only called by a dedicated blocking worker, never a runtime task.
            let data = tokio::runtime::Handle::current()
                .block_on(stream::cached_block(
                    &self.core,
                    &self.remote,
                    part,
                    self.generation,
                ))
                .ok_or(io::ErrorKind::UnexpectedEof)?;
            if data.total != self.block.total || data.tag != self.block.tag {
                return Err(io::ErrorKind::InvalidData.into());
            }
            self.block = data;
            self.part = part;
        }
        let offset = (self.pos % BLOCK) as usize;
        let n = dest.len().min(self.block.bytes.len() - offset);
        dest[..n].copy_from_slice(&self.block.bytes[offset..offset + n]);
        self.pos += n as u64;
        Ok(n)
    }
}

#[derive(Clone)]
enum Ready {
    File(Arc<File>, &'static str),
    Webm,
}

#[derive(Default)]
pub(in crate::media) struct Slot(tokio::sync::Mutex<Option<(String, Ready)>>);

// The service returned a complete 200 body instead of a seekable range.
// Keep this fallback bounded, just for preparing the selected video.
async fn sequential(
    mut response: reqwest::Response,
    core: &Arc<Core>,
    remote: &Remote,
) -> Result<File, StatusCode> {
    use tokio::io::{AsyncSeekExt, AsyncWriteExt};
    let cap = super::super::limit(core);
    let full = StatusCode::INSUFFICIENT_STORAGE;
    if response.status() != StatusCode::OK {
        return Err(StatusCode::BAD_GATEWAY);
    }
    if response.content_length().is_some_and(|n| n > cap) {
        return Err(full);
    }
    let mut file = tokio::fs::File::from_std(tempfile::tempfile().map_err(|_| full)?);
    let mut remaining = cap;
    while let Some(chunk) = stream::chunk(core, remote, &mut response).await? {
        if !remote.active(core).await {
            return Err(StatusCode::FORBIDDEN);
        }
        remaining = remaining.checked_sub(chunk.len() as u64).ok_or(full)?;
        file.write_all(&chunk).await.map_err(|_| full)?;
    }
    file.flush().await.map_err(|_| full)?;
    file.rewind().await.map_err(|_| full)?;
    Ok(file.into_std().await)
}

impl Slot {
    pub(in crate::media) fn clear(&self) {
        if let Ok(mut slot) = self.0.try_lock() {
            *slot = None;
        }
    }
    async fn prepare(&self, core: &Arc<Core>, remote: &Remote) -> Result<Ready, StatusCode> {
        let mut slot = self.0.lock().await;
        if !remote.active(core).await {
            return Err(StatusCode::FORBIDDEN);
        }
        if let Some((key, ready)) = &*slot {
            if key == &remote.key {
                return Ok(ready.clone());
            }
        }
        *slot = None;
        let generation = core.media.cache.epoch();
        let live = Arc::new(());
        let input = match stream::piece(core, remote, 0, generation, None).await? {
            stream::Piece::NonstandardRange => return Err(StatusCode::BAD_GATEWAY),
            stream::Piece::SharedFailure(status) => return Err(status),
            stream::Piece::Plain(body) => Err(sequential(body, core, remote).await?),
            stream::Piece::Bytes(reader) => {
                let block = reader.complete().await.ok_or(StatusCode::BAD_GATEWAY)?;
                Ok(Source {
                    core: core.clone(),
                    remote: remote.clone(),
                    block,
                    part: 0,
                    pos: 0,
                    generation,
                    live: Arc::downgrade(&live),
                })
            }
        };
        let ready = tokio::task::spawn_blocking(move || {
            let tmp = tempfile::Builder::new()
                .prefix("kuma-video-")
                .tempdir()
                .map_err(|_| StatusCode::INSUFFICIENT_STORAGE)?;
            let dest = tmp.path().join("video.mp4");
            let mut sequential = None;
            let format = match input {
                Ok(source) => {
                    let size = source.block.total;
                    matroska::convert(source, size, &dest)
                }
                Err(mut file) => {
                    let size = file
                        .metadata()
                        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
                        .len();
                    let result = matroska::convert(&mut file, size, &dest);
                    sequential = Some(file);
                    result
                }
            }
            .map_err(|_| StatusCode::UNPROCESSABLE_ENTITY)?;
            match format {
                matroska::Container::Webm => Ok(match sequential {
                    Some(file) => Ready::File(Arc::new(file), "video/webm"),
                    None => Ready::Webm,
                }),
                matroska::Container::Mp4 => {
                    let f = File::open(&dest).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
                    tmp.close().map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
                    Ok::<_, StatusCode>(Ready::File(Arc::new(f), "video/mp4"))
                }
            }
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)??;
        drop(live);
        if !remote.active(core).await {
            return Err(StatusCode::FORBIDDEN);
        }
        if generation == core.media.cache.epoch() {
            *slot = Some((remote.key.clone(), ready.clone()));
        }
        Ok(ready)
    }
}

pub(in crate::media) async fn serve(
    core: Arc<Core>,
    remote: Remote,
    range: Option<&str>,
    method: Method,
) -> Response {
    match core.media.remote_video.prepare(&core, &remote).await {
        Err(status) => status.into_response(),
        Ok(Ready::File(file, mime)) => play(
            file,
            Format { mime, tag: None },
            range,
            method == Method::HEAD,
            Some((core, remote)),
        ),
        Ok(Ready::Webm) => {
            let mut out = stream::serve(core, remote, range, method, false).await;
            if out.status().is_success() {
                out.headers_mut().insert(
                    axum::http::header::CONTENT_TYPE,
                    axum::http::HeaderValue::from_static("video/webm"),
                );
            }
            out
        }
    }
}
