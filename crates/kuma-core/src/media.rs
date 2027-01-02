//! A loopback gateway provides seekable resources for WebKit and WebView2.
//! The view receives only process-local capabilities, never file-serving paths
//! or credentials. Every remote read is tied to the current account.
mod backoff;
mod cache;
mod comic;
#[cfg(target_os = "macos")]
mod compat;
mod download;
mod indexed;
mod listener;
#[cfg(target_os = "macos")]
mod matroska;
mod native;
pub(crate) mod offline;
mod prefetch;
mod preview;
mod refresh;
mod stream;
mod thumbnail;
#[cfg(any(target_os = "ios", test))]
mod vorbis;
mod web;
use crate::{kikoeru, services, Core};
use axum::{
    body::Body,
    extract::{Path as Route, State},
    http::{header, HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
pub(crate) use cache::LIMIT;
use cache::{Cache, GIB};
pub(crate) use comic::subtitle_bytes;
pub(crate) use native::NativeRoute;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, OnceLock, RwLock, Weak,
    },
};
pub(crate) use thumbnail::scaled_jpeg;
use tokio::{
    io::{AsyncReadExt, AsyncSeekExt},
    net::TcpListener,
};
use tokio_util::io::ReaderStream;
use uuid::Uuid;
pub(crate) use web::MAX_URL;

#[derive(Clone)]
enum Source {
    Local(PathBuf),
    Indexed(indexed::Indexed),
    Comic(comic::Comic),
    Cover(indexed::Cover),
    Remote(Remote),
    Native(Box<native::Resource>, tokio::sync::watch::Receiver<()>),
}
impl Source {
    async fn remote(self, core: &Arc<Core>) -> Option<Remote> {
        match self {
            Source::Remote(resource) => Some(resource),
            Source::Cover(cover) => core
                .blocking(move |core| Ok(core.db.lock().ok().and_then(|db| cover.resolve(&db))))
                .await
                .ok()
                .flatten(),
            _ => None,
        }
    }
}
#[derive(Clone)]
struct Remote {
    url: String,
    token: Option<String>,
    scope: String,
    cache: bool,
    mime: Option<&'static str>,
    key: String,
    // Never serialized into a route. Copies of this immutable URL and scope
    // may share only a successful check for the same catalog revision.
    granted: Arc<AtomicU64>,
    // Only the lifetime of the decoder that opened this request. Never
    // part of the cache key or a WebView capability.
    native_stop: Option<tokio::sync::watch::Receiver<()>>,
}
fn work_id(v: &Value) -> Option<&str> {
    v["workId"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 8192)
}

fn media_key(scope: &str, url: &str, track: &Value) -> String {
    // A catalog size change signals replacement at the same URL. Missing or
    // unknown sizes retain the original offline-cache identity.
    match track["sizeBytes"].as_u64().filter(|size| *size > 0) {
        Some(n) => digest(&format!("{scope}/{n}"), url),
        None => digest(scope, url),
    }
}

fn url_path(url: &str) -> &str {
    url.split(['?', '#']).next().unwrap_or(url)
}

// A catalog entry is a filename, where '?' and '#' can be literal characters.
// Strip the query and fragment only when the supplied name is itself a URL.
fn track_name(track: &Value) -> Option<&str> {
    let name = track["relativePath"]
        .as_str()
        .filter(|name| !name.is_empty())?;
    let is_url = name.split_once("://").is_some_and(|(scheme, _)| {
        scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
    });
    Some(if is_url { url_path(name) } else { name })
}

impl Remote {
    fn from_track(url: &str, scope: &str, cache: bool, track: &Value) -> Self {
        let name = track_name(track).unwrap_or_else(|| url_path(url));
        let mime = mime_guess::from_path(name)
            .first_raw()
            .filter(|s| s.starts_with("audio/") || s.starts_with("video/"));
        Self {
            url: url.into(),
            scope: scope.into(),
            cache,
            mime,
            key: media_key(scope, url, track),
            granted: Default::default(),
            token: None,
            native_stop: None,
        }
    }

    fn content_type(&self, supplied: Option<&str>) -> String {
        let mime = supplied.unwrap_or("application/octet-stream");
        if matches!(
            mime.split(';').next().unwrap_or_default().trim(),
            "" | "application/octet-stream" | "binary/octet-stream"
        ) {
            self.mime.unwrap_or("application/octet-stream").to_owned()
        } else {
            mime.to_owned()
        }
    }

    fn active_blocking(&self, core: &Core) -> bool {
        if self.scope.starts_with("kikoeru:") {
            let Ok(db) = core.db.lock() else { return false };
            if !kikoeru::active_grant(&db, &self.url, &self.scope) {
                return false;
            }
            self.granted
                .store(core.kikoeru.grant_epoch(), Ordering::Release);
            return true;
        }
        !self.scope.starts_with("voice-comic:") || services::check_scope(core, &self.scope)
    }

    // A disk hit must work offline, including when an API token has expired.
    async fn active(&self, core: &Arc<Core>) -> bool {
        if self.scope.starts_with("voice-comic:") {
            return services::active_media(core, &self.scope).await;
        }
        if !self.scope.starts_with("kikoeru:") {
            return true;
        }
        loop {
            let epoch = self.granted.load(Ordering::Acquire);
            if epoch != 0 && epoch == core.kikoeru.grant_epoch() {
                return true;
            }
            let remote = self.clone();
            if !core
                .blocking(move |core| Ok(remote.active_blocking(core)))
                .await
                .unwrap_or(false)
            {
                return false;
            }
            // A switch may have committed while this task was rescheduled.
        }
    }
    async fn token(&self, core: &Arc<Core>) -> Result<Option<String>, String> {
        if self.scope.starts_with("kikoeru:") {
            let (token, scope) = kikoeru::authorize(core, &self.url, None).await?;
            if scope != self.scope {
                return Err("账号已切换，请重新打开作品。".into());
            }
            return Ok(token);
        }
        if self.scope.starts_with("voice-comic:") {
            let (scope, url) = (self.scope.clone(), self.url.clone());
            return core
                .blocking(move |core| services::media_token(core, &scope, &url).map(Some))
                .await;
        }
        Ok(self.token.clone())
    }
}
pub struct Gateway {
    max_bytes: AtomicU64,
    prefix: OnceLock<String>,
    // Only native decoder leases and explicit local file handles live here.
    sources: RwLock<HashMap<String, Source>>,
    web: web::Routes,
    slots: Box<indexed::Hints>,
    cache: Cache,
    thumbnails: thumbnail::Thumbnails,
    updates: OnceLock<refresh::Updates>,
    downloads: download::Downloads,
    prefetch: prefetch::Slot,
    #[cfg(target_os = "macos")]
    video: compat::LastVideo,
    #[cfg(target_os = "macos")]
    remote_video: compat::remote::Slot,
    control: tokio::sync::Mutex<()>,
    server: tokio::sync::Mutex<Option<listener::Server>>,
}
fn digest(scope: &str, url: &str) -> String {
    let mut sha = Sha256::new();
    sha.update(scope);
    sha.update([0]);
    sha.update(url);
    hex::encode(sha.finalize())
}
fn limit(core: &Core) -> u64 {
    core.media.max_bytes.load(Ordering::Acquire)
}

pub(crate) fn sync_limit(core: &Core, value: &Value) {
    let bytes = value
        .as_u64()
        .filter(|v| (GIB..=100 * GIB).contains(v) && v % GIB == 0)
        .unwrap_or(5 * GIB);
    core.media.max_bytes.store(bytes, Ordering::Release);
}
const CHANGED: &str = "mediaCache:completenessChanged";
const WEBKIT_WINDOW_MIN: u64 = 32 * 1024 * 1024;

impl Core {
    /// Stop speculative traffic when the connection changes. Active playback
    /// keeps its own reader on a download it has already joined.
    pub fn cancel_prefetch(&self) {
        self.media.prefetch.cancel();
    }

    /// Drop recreatable buffers without invalidating handles, disk cache or
    /// media bytes currently in use by the player.
    pub fn handle_memory_pressure(&self) {
        self.cancel_prefetch();
        self.media.downloads.reclaim_idle();
        self.media.thumbnails.clear();
        if let Some(updates) = self.media.updates.get() {
            updates.release();
        }
        self.media.web.clear();
        #[cfg(any(target_os = "ios", test))]
        for source in self
            .media
            .sources
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
        {
            if let Source::Native(resource, _) = source {
                if let Some(session) = &resource.vorbis {
                    session.trim_windows();
                }
            }
        }
    }

    /// Numeric gauges only. Download buffer bytes count owned block capacity,
    /// excluding network buffers, database pages and bytes held by readers.
    pub fn media_stats(&self) -> Value {
        let (native, local) = {
            let sources = self
                .media
                .sources
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let native = sources
                .values()
                .filter(|s| matches!(s, Source::Native(..)))
                .count();
            (native, sources.len() - native)
        };
        let (routes, route_bytes) = self.media.web.stats();
        let (images, image_bytes) = self.media.thumbnails.stats();
        let (downloads, buffers, transfers, transfer_limit) = self.media.downloads.stats();
        json!({
            "nativeRoutes":native, "localRoutes":local,
            "remoteRoutes":routes, "remoteRouteBytes":route_bytes,
            "remoteRouteLimit":web::COUNT, "remoteRouteByteLimit":web::BYTES,
            "thumbnailCount":images, "thumbnailBytes":image_bytes,
            "thumbnailByteLimit":thumbnail::MAX_CACHE,
            "activeDownloads":downloads,
            "activeDownloadBufferBytes":buffers,
            "activeDownloadBufferByteLimit":transfer_limit as u64 * cache::BLOCK,
            "activeTransfers":transfers, "transferLimit":transfer_limit,
            "prefetchActive":u8::from(self.media.prefetch.is_active())
        })
    }
}

impl Gateway {
    fn source_writer(&self) -> std::sync::RwLockWriteGuard<'_, HashMap<String, Source>> {
        self.sources.write().unwrap_or_else(|poison| {
            // Never resurrect a partially updated lease after a panic.
            let mut entries = poison.into_inner();
            entries.clear();
            self.sources.clear_poison();
            entries
        })
    }

    pub fn new(dir: &Path) -> Self {
        Self {
            max_bytes: AtomicU64::new(5 * GIB),
            prefix: OnceLock::new(),
            sources: Default::default(),
            web: Default::default(),
            slots: Box::new(std::array::from_fn(|_| Default::default())),
            cache: Cache::new(dir),
            thumbnails: Default::default(),
            updates: Default::default(),
            downloads: Default::default(),
            prefetch: Default::default(),
            #[cfg(target_os = "macos")]
            video: Default::default(),
            #[cfg(target_os = "macos")]
            remote_video: Default::default(),
            control: Default::default(),
            server: Default::default(),
        }
    }
    pub async fn start(&self, core: &Arc<Core>) -> Result<(), String> {
        self.ensure_listener(core).await.map(|_| ())
    }
    fn route(&self, id: &str, filename: &str) -> String {
        let ext = Path::new(filename)
            .extension()
            .and_then(|s| s.to_str())
            .filter(|s| s.len() <= 10 && s.bytes().all(|b| b.is_ascii_alphanumeric()))
            .unwrap_or("bin");
        format!(
            "{}{id}/file.{ext}",
            self.prefix
                .get()
                .map(String::as_str)
                .unwrap_or("http://127.0.0.1:0/kuma/test/")
        )
    }
    pub fn local(&self, path: &Path) -> String {
        let name = path.to_string_lossy();
        let id = digest("local", &name);
        self.source_writer()
            .insert(id.clone(), Source::Local(path.into()));
        self.local_route(&id, &name)
    }
    fn local_route(&self, id: &str, name: &str) -> String {
        #[cfg(target_os = "macos")]
        if compat::is_mkv(Path::new(name)) {
            return self.route(id, "video.mp4");
        }
        self.route(id, name)
    }
    pub fn remote(&self, url: &str, token: Option<&str>, scope: &str, cache: bool) -> String {
        self.named_remote(url, token, scope, cache, &Value::Null)
    }

    pub fn named_remote(
        &self,
        url: &str,
        token: Option<&str>,
        scope: &str,
        cache: bool,
        track: &Value,
    ) -> String {
        self.try_named_remote(url, token, scope, cache, track)
            .unwrap_or_else(|| self.route("unavailable", "file.bin"))
    }

    fn try_named_remote(
        &self,
        url: &str,
        token: Option<&str>,
        scope: &str,
        cache: bool,
        track: &Value,
    ) -> Option<String> {
        if url.len() > MAX_URL || scope.len() > MAX_URL || token.is_some_and(|t| t.len() > MAX_URL)
        {
            return None;
        }
        let mut source = Remote::from_track(url, scope, cache, track);
        if !scope.starts_with("kikoeru:") && !scope.starts_with("voice-comic:") {
            source.token = token.map(str::to_string);
        }
        let name = source
            .mime
            .and_then(|_| track_name(track))
            .unwrap_or_else(|| url_path(url));
        Some(self.route(&self.web.issue(&source, name)?, name))
    }
    fn lookup(&self, url: &str) -> Option<Source> {
        let id = url.strip_prefix(self.prefix.get()?)?.split('/').next()?;
        self.source(id)
    }

    // The normal queue limit applies to unwrapped addresses. Only an exact,
    // authenticated WebView route may exceed it due to base64 expansion.
    pub(crate) fn valid_queue_url(&self, raw: &str) -> bool {
        if raw.len() <= MAX_URL {
            return true;
        }
        if raw.len() > web::MAX_LINK {
            return false;
        }
        let Some((id, file)) = self
            .prefix
            .get()
            .and_then(|prefix| raw.strip_prefix(prefix))
            .and_then(|route| route.split_once('/'))
        else {
            return false;
        };
        self.route(id, file) == raw && self.web.resolve(id).is_some_and(|r| r.url.len() <= MAX_URL)
    }
    fn source(&self, id: &str) -> Option<Source> {
        if id.contains('.') {
            return self.web.resolve(id).map(Source::Remote);
        }
        if let Some(indexed) = indexed::Indexed::parse(id) {
            return Some(Source::Indexed(indexed));
        }
        if let Some(comic) = comic::Comic::parse(id) {
            return Some(Source::Comic(comic));
        }
        if let Some(cover) = indexed::Cover::parse(id) {
            return Some(Source::Cover(cover));
        }
        self.sources.read().ok()?.get(id).cloned()
    }
    // Callers in a library transaction must reuse their existing connection.
    // A withdrawn gateway link must never be saved as a durable file path.
    pub(crate) fn persistent_path(&self, db: &rusqlite::Connection, url: &str) -> Option<String> {
        if self
            .prefix
            .get()
            .is_some_and(|prefix| url.starts_with(prefix))
        {
            return self.resolve_path(url, db);
        }
        Some(url.to_owned())
    }

    pub(crate) fn original(&self, url: &str, core: &Core) -> Option<String> {
        self.resolve_path(url, &*core.db.lock().ok()?)
    }

    fn resolve_path(&self, url: &str, db: &rusqlite::Connection) -> Option<String> {
        match self.lookup(url)? {
            Source::Local(p) => Some(p.to_string_lossy().into_owned()),
            Source::Indexed(file) => file.resolve(self, db),
            Source::Cover(cover) => Some(cover.resolve(db)?.url),
            Source::Remote(r) => (!r.scope.starts_with("kikoeru:")
                || kikoeru::active_grant(db, &r.url, &r.scope))
            .then_some(r.url),
            // Comic history uses a stable media ID, never a filesystem path.
            Source::Comic(_) | Source::Native(..) => None,
        }
    }
    pub async fn dispatch(
        &self,
        core: &Arc<Core>,
        channel: &str,
        v: Value,
    ) -> Result<Value, String> {
        match channel {
            "mediaCache:recoverGateway" => {
                if v["resetRoutes"] == true {
                    core.network_changed();
                }
                Ok(json!({"restarted": self.ensure_listener(core).await?}))
            }
            "mediaCache:prefetchAudio" => self.prefetch_audio(core, &v, work_id(&v), None).await,
            "mediaCache:resolve" => {
                core.blocking(move |core| {
                    let work_id = work_id(&v);
                    let url = v["url"].as_str().ok_or("缺少媒体地址。")?;
                    if url.len() > web::MAX_LINK {
                        return Err("媒体地址过长。".into());
                    }
                    if let Some(source) = core.media.lookup(url) {
                        let valid = match source {
                            Source::Remote(r) if r.scope.starts_with("kikoeru:") => {
                                let valid =
                                    kikoeru::resource_scope(core, &r.url, work_id)? == r.scope;
                                if valid && r.cache {
                                    if let Some(local) = offline::resolve(core, &r.scope, &v) {
                                        return Ok(local);
                                    }
                                }
                                valid
                            }
                            Source::Remote(r) => r.active_blocking(core),
                            Source::Comic(file) => file.resolve(core).is_some(),
                            Source::Cover(cover) => cover
                                .resolve(&*core.db.lock().map_err(|_| "资料库不可用。")?)
                                .is_some(),
                            _ => true,
                        };
                        return valid
                            .then(|| json!(url))
                            .ok_or_else(|| "媒体地址已失效，请重新打开作品。".into());
                    }
                    let id = work_id.ok_or("缺少作品编号。")?;
                    let scope = kikoeru::resource_scope(core, url, Some(id))?;
                    if let Some(local) = offline::resolve(core, &scope, &v) {
                        return Ok(local);
                    }
                    let handle = core
                        .media
                        .try_named_remote(url, None, &scope, true, &v)
                        .ok_or("媒体地址过长或无效。")?;
                    Ok(json!(handle))
                })
                .await
            }
            "mediaCache:audioStatus" => {
                let keys = core
                    .blocking(move |core| {
                        let work_id = work_id(&v);
                        let tracks = v["tracks"]
                            .as_array()
                            .filter(|t| t.len() <= 256)
                            .ok_or("音轨参数无效。")?;
                        let mut keys = Vec::with_capacity(tracks.len());
                        for item in tracks {
                            let url = item["url"].as_str().unwrap_or_default();
                            keys.push(match core.media.lookup(url) {
                                Some(Source::Local(_) | Source::Indexed(_) | Source::Cover(_)) => {
                                    None
                                }
                                Some(Source::Comic(_) | Source::Native(..)) => None,
                                Some(Source::Remote(r)) => {
                                    if r.cache && r.active_blocking(core) {
                                        Some(r.key)
                                    } else {
                                        None
                                    }
                                }
                                None => kikoeru::resource_scope(core, url, work_id)
                                    .ok()
                                    .map(|scope| media_key(&scope, url, item)),
                            });
                        }
                        Ok(keys)
                    })
                    .await?;
                self.cache.status(keys).await
            }
            "mediaCache:stats" | "mediaCache:clear" | "mediaCache:setLimit" => {
                let _guard = self.control.lock().await;
                match channel {
                    "mediaCache:clear" => {
                        self.prefetch.cancel();
                        self.cache.shrink(0).await?;
                        self.thumbnails.clear();
                        services::covers::clear(core).await?;
                        if let Some(updates) = self.updates.get() {
                            updates.release();
                        }
                        if v["includeRecovery"] == true {
                            self.cache.clear_recovery().await?;
                        }
                        #[cfg(target_os = "macos")]
                        self.remote_video.clear();
                    }
                    "mediaCache:setLimit" => {
                        let new = v["maxBytes"]
                            .as_u64()
                            .filter(|n| (GIB..=100 * GIB).contains(n) && n % GIB == 0)
                            .ok_or("缓存上限必须是 1 至 100 GB 的整数。")?;
                        let previous = limit(core);
                        self.prefetch.cancel();
                        core.set_setting(LIMIT, &json!(new))?;
                        if let Err(e) = self.cache.shrink(new).await {
                            core.set_setting(LIMIT, &json!(previous))?;
                            return Err(e);
                        }
                    }
                    _ => {}
                }
                if channel != "mediaCache:stats" {
                    core.emit(CHANGED, Value::Null)
                }
                self.cache.stats(limit(core)).await
            }
            _ => Err("不支持的缓存操作。".into()),
        }
    }
}

impl Core {
    /// Only interactive hosts that handle replacement events should use
    /// cached pictures as a temporary display while validation is pending.
    pub fn enable_image_updates(&self) {
        self.media.updates.get_or_init(Default::default);
    }

    /// The desktop renderer shares one immutable image between views. Resolve
    /// only an existing image handle, never a caller-supplied path or origin.
    pub async fn read_work_image(self: &Arc<Self>, url: &str) -> Result<Vec<u8>, String> {
        use futures_util::StreamExt;
        const DENIED: &str = "无效的作品图片。";
        const LIMIT: usize = 24 << 20;
        const STREAM: &str = "work-image-stream";
        if url.len() > web::MAX_LINK {
            return Err(DENIED.into());
        }
        let handle = match self.media.lookup(url) {
            Some(source @ (Source::Cover(_) | Source::Remote(_))) => source,
            _ => return Err(DENIED.into()),
        };
        let source = handle.remote(self).await.ok_or(DENIED)?;
        if preview::image_limit(&source).is_none() || !source.active(self).await {
            return Err(DENIED.into());
        }
        let epoch = services::covers::generation(self);
        let reply = preview::serve(self.clone(), source.clone(), false)
            .await
            .map_err(|_| DENIED)?;
        if reply.status() != StatusCode::OK || reply.headers().contains_key(header::CONTENT_RANGE) {
            return Err(DENIED.into());
        }
        let size = reply
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok()?.parse::<usize>().ok());
        let forward = |response| {
            refresh::Updates::forward(self, &source, response, epoch);
            Err(STREAM.into())
        };
        if size.is_some_and(|n| n > LIMIT) {
            return forward(reply);
        }
        let (parts, body) = reply.into_parts();
        let mut body = body.into_data_stream();
        let mut bytes = Vec::with_capacity(size.unwrap_or_default());
        while let Some(chunk) = body.next().await {
            let chunk = chunk.map_err(|_| DENIED)?;
            if chunk.len() > LIMIT - bytes.len() {
                let start = futures_util::stream::iter([Ok(bytes.into()), Ok(chunk)]);
                return forward(Response::from_parts(
                    parts,
                    Body::from_stream(start.chain(body)),
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        if size.is_some_and(|n| n != bytes.len()) || !source.active(self).await {
            return Err(DENIED.into());
        }
        match image::guess_format(&bytes) {
            Ok(
                format @ (image::ImageFormat::Jpeg
                | image::ImageFormat::Png
                | image::ImageFormat::WebP
                | image::ImageFormat::Gif),
            ) => {
                if services::covers::complete(&bytes, format) {
                    Ok(bytes)
                } else {
                    Err(DENIED.into())
                }
            }
            _ => forward(Response::from_parts(parts, Body::from(bytes))),
        }
    }
}

pub(crate) fn remap_images(core: &Core, record: &mut Value, work_id: Option<&str>) {
    if let Some(cover) = record.get_mut("coverPath") {
        remap(core, cover, work_id);
    }
    if let Some(files) = record.get_mut("mediaFiles").and_then(Value::as_array_mut) {
        for file in files.iter_mut().filter(|f| f["type"] == "image") {
            remap(core, &mut file["url"], work_id);
        }
    }
}
fn remap(core: &Core, v: &mut Value, id: Option<&str>) {
    if let Some(url) = v
        .as_str()
        .filter(|url| url.starts_with("http://") || url.starts_with("https://"))
    {
        if core.media.lookup(url).is_none() {
            if let Ok(handle) = kikoeru::image_handle(core, url, id) {
                *v = json!(handle);
            } else {
                // Don't fetch a stale signed URL in the system webview.
                *v = Value::Null;
            }
        }
    }
}

async fn serve(
    State(weak): State<Weak<Core>>,
    Route((nonce, id, file)): Route<(String, String, String)>,
    headers: HeaderMap,
    method: Method,
) -> Response {
    let Some(core) = weak.upgrade() else {
        return StatusCode::GONE.into_response();
    };
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if core.media.prefix.get() != Some(&format!("http://{host}/kuma/{nonce}/")) {
        return StatusCode::NOT_FOUND.into_response();
    }
    #[cfg(any(target_os = "ios", test))]
    let mut vorbis = None;
    let (source, released) = match core.media.source(&id) {
        Some(Source::Native(resource, stop)) => {
            #[cfg(any(target_os = "ios", test))]
            {
                vorbis = resource.vorbis;
            }
            (Some(resource.source), Some(stop))
        }
        source => (source, None),
    };
    // A decoder can issue a final range or artwork request after its route
    // was retired. Reject unknown handles as usual, but only report failures
    // for resources we actually tried to serve (including genuine 404s).
    let registered = source.is_some();
    let native = released.is_some();
    let remote = matches!(&source, Some(Source::Remote(_) | Source::Cover(_)));
    let playable = matches!(&source, Some(Source::Remote(resource)) if resource.cache);
    let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let request = async {
        match source {
            None => StatusCode::NOT_FOUND.into_response(),
            #[cfg(any(target_os = "ios", test))]
            Some(source) if vorbis.is_some() => {
                vorbis
                    .unwrap()
                    .serve(core.clone(), source, range, method == Method::HEAD)
                    .await
            }
            Some(local @ (Source::Local(_) | Source::Indexed(_) | Source::Comic(_))) => {
                serve_local(
                    core.clone(),
                    local,
                    range,
                    method == Method::HEAD,
                    file == "preview.jpg",
                    native,
                )
                .await
            }
            Some(source) => match source.remote(&core).await {
                None => StatusCode::FORBIDDEN.into_response(),
                #[cfg(target_os = "macos")]
                Some(remote) if remote.cache && remote.mime == Some("video/x-matroska") => {
                    compat::remote::serve(core.clone(), remote, range, method).await
                }
                Some(resource)
                    if !resource.cache
                        && resource.scope.starts_with("kikoeru:")
                        && (file == "preview.jpg" || preview::image_limit(&resource).is_some())
                        && range.is_none()
                        && method == Method::GET =>
                {
                    preview::serve(core.clone(), resource, file == "preview.jpg")
                        .await
                        .unwrap_or_else(IntoResponse::into_response)
                }
                Some(resource) => {
                    stream::serve(core.clone(), resource, range, method, native).await
                }
            },
        }
    };
    let mut response = if let Some(stop) = released {
        let Some(response) = native::until_released(stop, request).await else {
            // Retiring the old decoder is neither an outage nor a retry.
            return StatusCode::GONE.into_response();
        };
        response
    } else {
        request.await
    };
    let code = response.status();
    if registered && (code.is_client_error() || code.is_server_error()) {
        // Local permission checks can synthesize a 403 even for a remote URL.
        let origin = response.extensions().get::<stream::FromServer>();
        let upstream = remote
            && (origin.is_some()
                || matches!(code, StatusCode::BAD_GATEWAY | StatusCode::GATEWAY_TIMEOUT));
        if upstream && playable {
            // Never put the sealed payload on the event bus. The stable
            // digest also identifies failures from later stream blocks.
            notify_transient(&core, id.split('.').next().unwrap_or(&id), code);
        }
        if !origin.is_some_and(|server| server.shared) {
            core.record_media_failure(upstream, code.as_u16());
        }
    }
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("private, no-store"),
    );
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        header::HeaderValue::from_static("nosniff"),
    );
    response
}

// WebKit can report source-not-supported even after receiving 206 headers.
// Only send the already published handle, never its URL or scope.
fn notify_transient(core: &Core, id: &str, code: StatusCode) {
    if transient(code) {
        core.emit("mediaCache:transientFailure", json!(id));
    }
}

fn transient(code: StatusCode) -> bool {
    code.is_server_error()
        || matches!(
            code,
            StatusCode::REQUEST_TIMEOUT | StatusCode::TOO_MANY_REQUESTS
        )
}

#[derive(Debug, PartialEq)]
struct Range {
    start: u64,
    end: u64,
    partial: bool,
}
impl Range {
    fn parse(value: Option<&str>, size: u64) -> Option<Self> {
        if size == 0 {
            return None;
        }
        let Some(v) = value else {
            return Some(Self {
                start: 0,
                end: size - 1,
                partial: false,
            });
        };
        let (start, end) = v.strip_prefix("bytes=")?.trim().split_once('-')?;
        let (start, end) = if start.is_empty() {
            let len: u64 = end.parse().ok()?;
            (size.saturating_sub(len), size - 1)
        } else {
            (
                start.parse().ok()?,
                if end.is_empty() {
                    size - 1
                } else {
                    end.parse::<u64>().ok()?.min(size - 1)
                },
            )
        };
        (start <= end && start < size).then_some(Self {
            start,
            end,
            partial: true,
        })
    }
    // WebKit requests the whole remainder again when its read-ahead buffer
    // advances. Return one contiguous window, retaining the true file length
    // in Content-Range. Full downloads, suffix requests and probes stay intact.
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    fn webkit_window(mut self, request: Option<&str>, size: u64, mime: &str, head: bool) -> Self {
        let suffix = request
            .and_then(|value| value.strip_prefix("bytes="))
            .is_some_and(|value| value.trim_start().starts_with('-'));
        if self.partial
            && !head
            && !suffix
            && size > WEBKIT_WINDOW_MIN
            && (mime.starts_with("audio/") || mime.starts_with("video/"))
        {
            self.end = self.end.min(self.start.saturating_add(cache::BLOCK - 1));
        }
        self
    }

    fn response(&self, size: u64, mime: &str, body: Body) -> Response {
        let mut response = Response::builder()
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_TYPE, mime)
            .header(header::CONTENT_LENGTH, self.end - self.start + 1);
        if self.partial {
            response = response.status(206).header(
                header::CONTENT_RANGE,
                format!("bytes {}-{}/{size}", self.start, self.end),
            );
        }
        response
            .body(body)
            .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
    }
}
fn invalid_range(size: u64) -> Response {
    Response::builder()
        .status(416)
        .header(header::CONTENT_RANGE, format!("bytes */{size}"))
        .body(Body::empty())
        .unwrap()
}

async fn serve_local(
    core: Arc<Core>,
    local: Source,
    range: Option<&str>,
    head: bool,
    preview: bool,
    _native: bool,
) -> Response {
    let owner = core.clone();
    let path = tokio::task::spawn_blocking(move || {
        if let Source::Comic(file) = local {
            return file.resolve(&owner);
        }
        let path = {
            let db = owner.db.lock().ok()?;
            match local {
                Source::Local(path) if crate::library::owns_file(&db, &path.to_string_lossy()) => {
                    path
                }
                Source::Indexed(file) => PathBuf::from(file.resolve(&owner.media, &db)?),
                _ => return None,
            }
        };
        crate::library::is_bound_path(&path).then_some(path)
    })
    .await
    .unwrap_or_default();
    let Some(path) = path else {
        return StatusCode::FORBIDDEN.into_response();
    };
    #[cfg(target_os = "macos")]
    if compat::is_mkv(&path)
        || path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("mp4"))
    {
        return compat::serve(core, path, range, head).await;
    }
    let mime = mime_guess::from_path(&path).first_or_octet_stream();
    if preview && mime.as_ref() == "image/jpeg" {
        if let Some(bytes) = core.media.thumbnails.preview(path.clone()).await {
            let size = bytes.len() as u64;
            let Some(span) = Range::parse(range, size) else {
                return invalid_range(size);
            };
            let body = if head {
                Body::empty()
            } else {
                Body::from(bytes.slice(span.start as usize..=span.end as usize))
            };
            return span.response(size, "image/jpeg", body);
        }
    }
    let Ok(mut file) = tokio::fs::File::open(&path).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(meta) = file.metadata().await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !meta.is_file() {
        return StatusCode::FORBIDDEN.into_response();
    }
    let size = meta.len();
    if size == 0 && range.is_none() {
        return Response::builder()
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_LENGTH, 0)
            .header(header::CONTENT_TYPE, mime.as_ref())
            .body(Body::empty())
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    }
    let Some(span) = Range::parse(range, size) else {
        return invalid_range(size);
    };
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let span = if _native {
        span
    } else {
        span.webkit_window(range, size, mime.as_ref(), head)
    };
    if file
        .seek(std::io::SeekFrom::Start(span.start))
        .await
        .is_err()
    {
        return invalid_range(size);
    }
    let body = if head {
        Body::empty()
    } else {
        Body::from_stream(ReaderStream::with_capacity(
            file.take(span.end - span.start + 1),
            128 * 1024,
        ))
    };
    drop(core);
    span.response(size, mime.as_ref(), body)
}

#[cfg(test)]
mod tests;
