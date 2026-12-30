//! AVPlayer cannot read Vorbis. Expose a seekable, virtual PCM16 WAV only on
//! that decoder's route. The library, WebView, prefetch and persistent cache
//! continue to use the original compressed media.
mod decoder;
mod input;
#[cfg(test)]
mod tests;

use super::{Body, Core, IntoResponse, Range, Response, Source, StatusCode};
use axum::body::Bytes;
use decoder::{Decoder, Wave, HEADER};
use serde_json::Value;
use std::{
    future::Future,
    io,
    sync::{
        atomic::{AtomicBool, AtomicU16, Ordering},
        Arc, Mutex, OnceLock,
    },
};
use tokio::sync::{mpsc, oneshot, watch, Semaphore};

const UNSUPPORTED: StatusCode = StatusCode::UNSUPPORTED_MEDIA_TYPE;
const CORRUPT: StatusCode = StatusCode::UNPROCESSABLE_ENTITY;
const DENIED: StatusCode = StatusCode::FORBIDDEN;
const CANCEL: StatusCode = StatusCode::GONE;
const NETWORK: StatusCode = StatusCode::BAD_GATEWAY;
type Outcome<T> = Result<T, StatusCode>;

pub(super) struct Session {
    work: Option<String>,
    relative: Option<String>,
    stop: watch::Receiver<()>,
    wave: OnceLock<Wave>,
    windows: input::Windows,
    last_error: Mutex<Option<StatusCode>>,
    workers: Arc<Semaphore>,
}

impl Session {
    pub(super) fn trim_windows(&self) {
        self.windows.trim();
    }

    pub(super) fn new(stop: watch::Receiver<()>, track: &Value) -> Self {
        Self {
            work: track["workId"].as_str().map(str::to_owned),
            relative: track["relativePath"].as_str().map(str::to_owned),
            stop,
            wave: OnceLock::new(),
            windows: input::Windows::default(),
            last_error: Mutex::new(None),
            // Permit a concurrent seek without spawning unbounded decoders.
            workers: Arc::new(Semaphore::new(2)),
        }
    }

    pub(super) fn failure(&self) -> Option<&'static str> {
        match self.last_error.lock().ok()?.as_ref()?.as_u16() {
            403 => Some("permission"),
            415 => Some("unsupported"),
            422 => Some("decode"),
            502 | 504 => Some("network"),
            _ => None,
        }
    }

    fn record(&self, status: StatusCode) {
        if matches!(
            status,
            DENIED | UNSUPPORTED | CORRUPT | NETWORK | StatusCode::GATEWAY_TIMEOUT
        ) {
            if let Ok(mut saved) = self.last_error.lock() {
                // A simultaneous AVPlayer probe cannot demote an authorization
                // failure to a format error, or a format error to a retry.
                match (*saved, status) {
                    (Some(DENIED), _) => (),
                    (Some(UNSUPPORTED | CORRUPT), s) if s != DENIED => (),
                    _ => *saved = Some(status),
                }
            }
        }
    }

    pub(super) async fn serve(
        self: Arc<Self>,
        core: Arc<Core>,
        source: Source,
        range: Option<&str>,
        head: bool,
    ) -> Response {
        let Ok(permit) = self.workers.clone().acquire_owned().await else {
            return CANCEL.into_response();
        };
        let (tx, mut rx) = mpsc::channel(2);
        let (send, ready) = oneshot::channel();
        let task = Arc::new(Task {
            session: self.clone(),
            tx,
            positioning: AtomicBool::new(true),
            input_error: AtomicU16::new(0),
            server_failure: OnceLock::new(),
        });
        let range = range.map(str::to_owned);
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let (span, size, decoder) =
                match task.prepare(core.clone(), source, range.as_deref(), head) {
                    Ok(result) => result,
                    Err(status) => {
                        let status = task.status(status);
                        task.session.record(status);
                        let _ = send.send(Err((status, task.server_failure.get().copied())));
                        return;
                    }
                };
            if send.send(Ok((span, size))).is_err() {
                return;
            }
            if let Some(mut decoder) = decoder {
                if let Err(status) = decoder.finish(&task) {
                    let status = task.status(status);
                    task.session.record(status);
                    if status != CANCEL {
                        // The WAV headers were already sent. The normal
                        // gateway response handler will only see a 206.
                        if let Some((actual, false)) = task.server_failure.get() {
                            core.record_media_failure(true, actual.as_u16());
                        }
                        let _ = task.send(Err(io::Error::other("音频流中断")));
                    }
                }
            }
        });
        match ready.await.unwrap_or(Err((CORRUPT, None))) {
            Ok((None, size)) => super::invalid_range(size),
            Ok((Some(span), size)) => {
                let body = if head {
                    Body::empty()
                } else {
                    Body::from_stream(async_stream::stream! {
                        while let Some(chunk) = rx.recv().await {
                            yield chunk;
                        }
                    })
                };
                span.response(size, "audio/wav", body)
            }
            Err((status, server)) => {
                self.record(status);
                if let Some((actual, shared)) = server {
                    let mut response = actual.into_response();
                    response
                        .extensions_mut()
                        .insert(super::stream::FromServer { shared });
                    response
                } else {
                    status.into_response()
                }
            }
        }
    }
}

// All codec work and blocking Read + Seek calls stay on a blocking worker.
// Closing a socket or replacing the route also interrupts an outstanding
// upstream read, even if the decoder has not returned HTTP headers yet.
struct Task {
    session: Arc<Session>,
    tx: mpsc::Sender<io::Result<Bytes>>,
    positioning: AtomicBool,
    input_error: AtomicU16,
    // Only real HTTP replies belong here. Internal decoder and permission
    // failures have their own classification. Scope it to one range request.
    server_failure: OnceLock<(StatusCode, bool)>,
}

impl Task {
    fn check(&self) -> Outcome<()> {
        if self.tx.is_closed() || self.session.stop.has_changed().is_err() {
            return Err(CANCEL);
        }
        if let Ok(status) = StatusCode::from_u16(self.input_error.load(Ordering::Relaxed)) {
            return Err(status);
        }
        Ok(())
    }

    fn status(&self, fallback: StatusCode) -> StatusCode {
        self.check().err().unwrap_or(fallback)
    }

    fn wait<T>(&self, future: impl Future<Output = Outcome<T>>) -> Outcome<T> {
        self.check()?;
        let mut stop = self.session.stop.clone();
        tokio::runtime::Handle::current().block_on(async {
            tokio::select! {
                biased;
                _ = stop.changed() => Err(CANCEL),
                _ = self.tx.closed() => Err(CANCEL),
                result = future => result,
            }
        })
    }

    fn send(&self, chunk: io::Result<Bytes>) -> Outcome<()> {
        self.wait(async { self.tx.send(chunk).await.map_err(|_| CANCEL) })
    }

    fn prepare(
        self: &Arc<Self>,
        core: Arc<Core>,
        source: Source,
        range: Option<&str>,
        head: bool,
    ) -> Outcome<(Option<Range>, u64, Option<Decoder>)> {
        self.check()?;
        input::authorize(&core, &source, &self.session)?;
        let mut opened = None;
        let wave = if let Some(wave) = self.session.wave.get() {
            *wave
        } else {
            let stream = Decoder::open(self, core.clone(), source.clone(), 0)?;
            let wave = stream.wave;
            opened = Some(stream);
            wave
        };
        let size = wave.size();
        let Some(span) = Range::parse(range, size) else {
            return Ok((None, size, None));
        };
        if !head && span.start < HEADER {
            let end = (span.end + 1).min(HEADER) as usize;
            self.send(Ok(Bytes::copy_from_slice(
                &wave.header()[span.start as usize..end],
            )))?;
        }
        if head || span.end < HEADER {
            return Ok((Some(span), size, None));
        }
        let mut decoder = match opened {
            Some(decoder) => decoder,
            None => Decoder::open(self, core, source, span.start)?,
        };
        // Produce one chunk before replying. A malformed stream or failed
        // seek can still be classified before a 206 response is committed.
        decoder.start(self, &span)?;
        Ok((Some(span), size, Some(decoder)))
    }
}
