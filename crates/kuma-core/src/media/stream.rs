use super::{
    cache::{Block, BLOCK},
    download::Reader,
    *,
};
mod seek;
use crate::services::covers;
use axum::body::Bytes;
use reqwest::Response as Upstream;
use std::{
    future::Future,
    io::{Error, ErrorKind},
    time::Duration,
};

const FAILED: StatusCode = StatusCode::BAD_GATEWAY;

#[derive(Clone)]
pub(super) struct FromServer {
    pub shared: bool,
}

#[derive(Clone)]
pub(super) struct Redirected;

// On a network transition an old socket may not fail immediately. Expire
// idle audio reads before the renderer retries. Slow but advancing transfers,
// long video requests and catalog traffic retain their normal limits.
async fn audio_deadline<T>(
    source: &Remote,
    request: impl Future<Output = T>,
) -> Result<T, StatusCode> {
    if source.mime.is_some_and(|mime| mime.starts_with("audio/")) {
        tokio::time::timeout(Duration::from_secs(10), request)
            .await
            .map_err(|_| StatusCode::GATEWAY_TIMEOUT)
    } else {
        Ok(request.await)
    }
}

fn transport_status(error: reqwest::Error) -> StatusCode {
    // A timeout says nothing about Range support. Falling back to another
    // fetch here would make a blocked first read wait through two timeouts.
    if error.is_timeout() {
        StatusCode::GATEWAY_TIMEOUT
    } else {
        FAILED
    }
}

async fn media_route(
    core: &Arc<Core>,
    source: &Remote,
) -> Result<Option<Arc<crate::routes::Plan>>, StatusCode> {
    if source.scope.starts_with("kikoeru:") {
        kikoeru::media_plan(core, &source.url, &source.scope)
            .await
            .map_err(|_| StatusCode::FORBIDDEN)
    } else if source.scope.starts_with("voice-comic:") {
        services::media_plan(core, &source.scope, &source.url)
            .await
            .map(Some)
            .map_err(|_| StatusCode::FORBIDDEN)
    } else {
        Ok(None)
    }
}

pub(super) async fn fetch(
    core: &Arc<Core>,
    source: &Remote,
    range: Option<&str>,
    method: Method,
) -> Result<Upstream, StatusCode> {
    let response = fetch_inner(core, source, range, method, None).await?;
    // Check before choosing a cached block, a direct stream or a replay.
    // Chunked error documents have no length to qualify as a cache block.
    if source.cache && document_response(&response) {
        return Err(FAILED);
    }
    Ok(response)
}

fn document_response(response: &Upstream) -> bool {
    response.status().is_success()
        && response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(cache::error_document)
}

pub(super) async fn fetch_cover(
    core: &Arc<Core>,
    source: &Remote,
    validator: Option<&covers::Validator>,
) -> Result<Upstream, StatusCode> {
    let validator =
        validator.filter(|v| preview::image_limit(source).is_some() && covers::valid_etag(&v.etag));
    fetch_inner(core, source, None, Method::GET, validator).await
}

async fn fetch_inner(
    core: &Arc<Core>,
    source: &Remote,
    range: Option<&str>,
    method: Method,
    validator: Option<&covers::Validator>,
) -> Result<Upstream, StatusCode> {
    let Some(plan) = media_route(core, source).await? else {
        return audio_deadline(source, open(core, source, range, method, None, validator)).await?;
    };
    let get = method == Method::GET;
    let primary = plan.primary();
    let request = |base| {
        audio_deadline(
            source,
            open(
                core,
                source,
                range,
                method.clone(),
                Some((primary, base)),
                validator,
            ),
        )
    };
    let call = |base| async move {
        let resp = request(base).await??;
        Ok((resp, base))
    };
    let (mut resp, used) = plan
        .run(core, true, call, |result| match result {
            Ok((resp, _)) => transient(resp.status()),
            Err(code) => transient(*code),
        })
        .await?;
    if get && plan.automatic() && resp.status().is_success() {
        let initial = bounds(&resp);
        resp.extensions_mut().insert(Transfer {
            route: plan.clone(),
            used: used.to_owned(),
            received: 0,
            initial,
        });
    }
    Ok(resp)
}

// One bounded continuation of a broken GET. The original response and gateway
// handle stay alive, so a decoder never has to reopen or reset its clock.
#[derive(Clone)]
struct Transfer {
    route: Arc<crate::routes::Plan>,
    used: String,
    received: u64,
    initial: Option<(u64, u64, u64)>,
}

fn bounds(response: &Upstream) -> Option<(u64, u64, u64)> {
    if response.status() == StatusCode::OK {
        let size = response.content_length()?;
        return Some((0, size.checked_sub(1)?, size));
    }
    let (start, end, total) = partial_bounds(response)?;
    Some((start, end, total?))
}

pub(super) fn partial_bounds(response: &Upstream) -> Option<(u64, u64, Option<u64>)> {
    let (start, end, total) = content_range(response)?;
    // A HEAD has an empty body even when it declares the GET length.
    if let Some(value) = response.headers().get(header::CONTENT_LENGTH) {
        if value.to_str().ok()?.parse::<u64>().ok()? != end - start + 1 {
            return None;
        }
    }
    Some((start, end, total))
}

fn content_range(response: &Upstream) -> Option<(u64, u64, Option<u64>)> {
    let mut values = response
        .headers()
        .get_all(header::CONTENT_RANGE)
        .into_iter();
    let (unit, range) = values.next()?.to_str().ok()?.split_once(' ')?;
    if values.next().is_some() || !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let (span, total) = range.trim().split_once('/')?;
    let (start, end) = span.split_once('-')?;
    let (start, end) = (start.parse::<u64>().ok()?, end.parse::<u64>().ok()?);
    let total = match total {
        "*" => None,
        size => Some(size.parse::<u64>().ok()?),
    };
    (response.status() == StatusCode::PARTIAL_CONTENT
        && start <= end
        && end < total.unwrap_or(u64::MAX))
    .then_some((start, end, total))
}

async fn read_chunk(source: &Remote, response: &mut Upstream) -> Result<Option<Bytes>, StatusCode> {
    audio_deadline(source, response.chunk())
        .await?
        .map_err(transport_status)
}

pub(super) async fn chunk(
    core: &Arc<Core>,
    source: &Remote,
    response: &mut Upstream,
) -> Result<Option<Bytes>, StatusCode> {
    if response.extensions().get::<Transfer>().is_none() {
        return read_chunk(source, response).await;
    }
    let result = tokio::time::timeout(Duration::from_secs(4), read_chunk(source, response))
        .await
        .unwrap_or(Err(StatusCode::GATEWAY_TIMEOUT));
    if let Ok(Some(bytes)) = &result {
        response
            .extensions_mut()
            .get_mut::<Transfer>()
            .unwrap()
            .received += bytes.len() as u64;
        return result;
    }
    let transfer = response.extensions_mut().remove::<Transfer>().unwrap();
    if result.is_ok()
        && transfer
            .initial
            .is_none_or(|(start, end, _)| end - start + 1 == transfer.received)
    {
        return result;
    }
    let error = result.err().unwrap_or(FAILED);
    transfer.route.failed(core, &transfer.used).await;
    let (start, end, total) = transfer.initial.ok_or(error)?;
    let offset = start
        .checked_add(transfer.received)
        .filter(|n| *n <= end)
        .ok_or(error)?;
    let next = media_route(core, source).await?.ok_or(error)?;
    let range = format!("bytes={offset}-{end}");
    let primary = next.primary();
    let range = range.as_str();
    let used = transfer.used.as_str();
    let tag = validator(response);
    let resumed = next
        .run(
            core,
            false,
            |base| async move {
                if base == used {
                    return Err(error);
                }
                let resp = audio_deadline(
                    source,
                    open(
                        core,
                        source,
                        Some(range),
                        Method::GET,
                        Some((primary, base)),
                        None,
                    ),
                )
                .await??;
                // Explicit audio/video copies bypass the cache but share this
                // continuation. Never append an error page to their prefix.
                if ((source.cache || source.mime.is_some()) && document_response(&resp))
                    || bounds(&resp) != Some((offset, end, total))
                    || validator(&resp) != tag
                {
                    return Err(FAILED);
                }
                Ok(resp)
            },
            |r| r.as_ref().is_err_and(|code| transient(*code)),
        )
        .await?;
    *response = resumed;
    read_chunk(source, response).await
}

fn auth_failure(error: String) -> StatusCode {
    if error.starts_with("KIKOERU_ERROR:offline:") {
        FAILED
    } else {
        StatusCode::FORBIDDEN
    }
}

async fn open(
    core: &Arc<Core>,
    source: &Remote,
    range: Option<&str>,
    method: Method,
    route: Option<(&str, &str)>,
    validator: Option<&covers::Validator>,
) -> Result<Upstream, StatusCode> {
    let (token, retry) = if source.scope.starts_with("kikoeru:") {
        let access = kikoeru::authorize_at(
            core,
            &source.url,
            None,
            Some(&source.scope),
            route.map(|(_, base)| base),
        )
        .await
        .map_err(auth_failure)?;
        (access.token, access.retry)
    } else {
        (
            source
                .token(core)
                .await
                .map_err(|_| StatusCode::FORBIDDEN)?,
            None,
        )
    };
    let origin = if let Some((primary, base)) = route {
        let tail = source
            .url
            .strip_prefix(primary)
            .filter(|s| s.starts_with("/api/"))
            .ok_or(StatusCode::FORBIDDEN)?;
        url::Url::parse(&format!("{base}{tail}"))
    } else {
        url::Url::parse(&source.url)
    }
    .map_err(|_| FAILED)?;
    // An alternate route or redirect may have a different representation.
    // Only send an opaque tag back to the exact URL that supplied it.
    let tag = validator
        .filter(|v| v.target == <[u8; 32]>::from(Sha256::digest(origin.as_str().as_bytes())))
        .map(|v| v.etag.as_str());
    let request = |url: &url::Url, token: Option<&str>, etag: Option<&str>| {
        let mut req = core
            .http
            .request(method.clone(), url.clone())
            .header(header::ACCEPT_ENCODING, "identity");
        if let Some(token) = token {
            req = req.bearer_auth(token);
        }
        if let Some(r) = range {
            req = req.header(header::RANGE, r);
        }
        if let Some(value) = etag {
            req = req.header(header::IF_NONE_MATCH, value);
        }
        req.send()
    };
    let mut resp = request(&origin, token.as_deref(), tag)
        .await
        .map_err(transport_status)?;
    // Only the first, authenticated API hop can trigger a read retry. Never
    // attach credentials to redirect targets, even within the same origin.
    if matches!(method, Method::GET | Method::HEAD)
        && matches!(
            resp.status(),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
        )
    {
        if let (Some(retry), Some(rejected)) = (retry, token) {
            drop(resp);
            let renewed = retry.renew(core, &rejected).await.map_err(auth_failure)?;
            if !source.active(core).await {
                return Err(StatusCode::FORBIDDEN);
            }
            resp = request(&origin, Some(&renewed), tag)
                .await
                .map_err(transport_status)?;
        }
    }
    let mut redirects = 0;
    while resp.status().is_redirection() {
        if resp.status() == StatusCode::NOT_MODIFIED {
            let sent = tag
                .filter(|_| redirects == 0 && resp.url() == &origin)
                .ok_or(FAILED)?;
            // If-None-Match uses weak comparison. A conflicting or duplicate
            // ETag cannot validate our bytes, even on the original route.
            let mut tags = resp.headers().get_all(header::ETAG).into_iter();
            if let Some(value) = tags.next() {
                let actual = value.to_str().map_err(|_| FAILED)?;
                if tags.next().is_some()
                    || actual.strip_prefix("W/").unwrap_or(actual)
                        != sent.strip_prefix("W/").unwrap_or(sent)
                {
                    return Err(FAILED);
                }
            }
            break;
        }
        if redirects == 4 || !source.scope.starts_with("kikoeru:") {
            return Err(FAILED);
        }
        redirects += 1;
        let next = resp
            .url()
            .join(
                resp.headers()
                    .get(header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or(FAILED)?,
            )
            .map_err(|_| FAILED)?;
        if !kikoeru::is_allowed_resource(&origin.origin().ascii_serialization(), next.as_str()) {
            return Err(StatusCode::FORBIDDEN);
        }
        drop(resp);
        resp = request(&next, None, None).await.map_err(transport_status)?;
    }
    if redirects > 0 {
        resp.extensions_mut().insert(Redirected);
    }
    if !source.active(core).await {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(resp)
}

// Many Kikoeru handles have no extension and redirect to a signed object.
// Follow the same validated targets as playback, without forwarding a token.
pub(crate) async fn subtitle_bytes(
    core: &Arc<Core>,
    url: &str,
    max: usize,
) -> Result<Vec<u8>, String> {
    let path = url.to_owned();
    let source = Remote {
        granted: Default::default(),
        url: url.to_owned(),
        token: None,
        scope: core
            .blocking(move |core| kikoeru::resource_scope(core, &path, None))
            .await?,
        cache: false,
        key: String::new(),
        mime: None,
        native_stop: None,
    };
    let mut response = fetch(core, &source, None, Method::GET)
        .await
        .map_err(|_| "下载字幕失败，请检查连接或重新登录。")?;
    if !response.status().is_success() {
        return Err(format!("下载字幕失败，HTTP {}", response.status().as_u16()));
    }
    if response
        .content_length()
        .is_some_and(|size| size > max as u64)
    {
        return Err("字幕文件过大。".into());
    }
    let mut data = vec![];
    while let Some(chunk) = chunk(core, &source, &mut response)
        .await
        .map_err(|_| "读取字幕失败。")?
    {
        if data.len() + chunk.len() > max {
            return Err("字幕文件过大。".into());
        }
        data.extend_from_slice(&chunk);
    }
    if !source.active(core).await {
        return Err("账号已切换。".into());
    }
    Ok(data)
}

pub(super) fn direct(resp: Upstream, head: bool, core: Arc<Core>, source: Remote) -> Response {
    let mut out = Response::builder()
        .status(resp.status())
        .extension(FromServer { shared: false });
    for name in [
        header::CONTENT_TYPE,
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
        header::ETAG,
        header::LAST_MODIFIED,
    ] {
        if let Some(value) = resp.headers().get(&name) {
            out = out.header(name, value)
        }
    }
    out.body(if !head {
        stream_body(resp, source, core, None)
    } else if resp.headers().contains_key(header::CONTENT_LENGTH) {
        Body::empty()
    } else {
        // A HEAD carries no body. An exact zero size hint would make Axum
        // advertise an empty file when the upstream GET length is unknown.
        Body::from_stream(futures_util::stream::empty::<Result<Bytes, Error>>())
    })
    .unwrap_or_else(|_| FAILED.into_response())
}

fn empty_probe(response: &Upstream) -> bool {
    let mut ranges = response
        .headers()
        .get_all(header::CONTENT_RANGE)
        .into_iter();
    response.status() == StatusCode::RANGE_NOT_SATISFIABLE
        && ranges
            .next()
            .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"bytes */0"))
        && ranges.next().is_none()
}

// A cold HEAD and a replay after a nonstandard block both ask the server
// for the original range. Short replies are valid, but a 206 must identify
// the requested bytes even when the complete length is unknown.
async fn relay_request(
    core: Arc<Core>,
    source: Remote,
    range: Option<&str>,
    method: Method,
    native: bool,
) -> Result<Response, StatusCode> {
    let head = method == Method::HEAD;
    let resp = fetch(&core, &source, range, method).await?;
    if resp.status() == StatusCode::PARTIAL_CONTENT {
        let (start, end, total) = partial_bounds(&resp).ok_or(FAILED)?;
        // Use the minimum possible size for validation only. The forwarded
        // response retains its original unknown length.
        let Some(wanted) = Range::parse(range, total.unwrap_or(end + 1)) else {
            return total.map(invalid_range).ok_or(FAILED);
        };
        if start != wanted.start || end > wanted.end {
            return Err(FAILED);
        }
    }
    Ok(if head {
        direct(resp, true, core, source)
    } else {
        bypass(resp, range, source, core, native)
    })
}

// Some NAS endpoints return the entire object even for a 2-byte browser
// probe. Synthesize a valid range response without buffering the whole video.
fn bypass(
    resp: Upstream,
    range: Option<&str>,
    source: Remote,
    core: Arc<Core>,
    native: bool,
) -> Response {
    let Some(total) = resp
        .content_length()
        .filter(|_| resp.status() == StatusCode::OK && range.is_some())
    else {
        return direct(resp, false, core, source);
    };
    let Some(span) = Range::parse(range, total) else {
        return invalid_range(total);
    };
    // Accept a single sequential stream when the first probe begins at zero.
    // Emulating a 2-byte probe here would redownload the object for every seek.
    if span.start == 0 && !native {
        return direct(resp, false, core, source);
    }
    let mime = source.content_type(
        resp.headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
    );
    span.response(total, &mime, stream_body(resp, source, core, Some(&span)))
}

// Direct responses (including short seek tails) and Range emulation both
// need the same idle deadline and account checks as a cached read.
fn stream_body(mut resp: Upstream, source: Remote, core: Arc<Core>, span: Option<&Range>) -> Body {
    let mut skip = span.map_or(0, |range| range.start);
    let mut left = span.map(|range| range.end - range.start + 1);
    // A chunked 206 still declares a span. Stop at its final byte and
    // report an early EOF just as we do for an emulated range.
    if source.cache
        && resp.status() == StatusCode::PARTIAL_CONTENT
        && resp.content_length().is_none()
    {
        left = content_range(&resp).map(|(start, end, _)| end - start + 1);
    }
    Body::from_stream(async_stream::stream! {
        while left != Some(0) {
            let bytes = match chunk(&core, &source, &mut resp).await {
                Ok(Some(bytes)) => bytes,
                Ok(None) if left.is_none() => break,
                failed => {
                    upstream_error(&core, &source, failed.err().unwrap_or(FAILED)).await;
                    yield Err(Error::new(ErrorKind::UnexpectedEof, "上游媒体传输中断"));
                    break;
                }
            };
            if !source.active(&core).await {
                yield Err(Error::new(ErrorKind::PermissionDenied, "媒体账号已切换"));
                break;
            }
            let Some(remaining) = left.as_mut() else {
                yield Ok(bytes);
                continue;
            };
            if skip >= bytes.len() as u64 {
                skip -= bytes.len() as u64;
                continue;
            }
            let len = (*remaining).min(bytes.len() as u64 - skip);
            *remaining -= len;
            yield Ok(bytes.slice(skip as usize..(skip + len) as usize));
            skip = 0;
        }
    })
}

async fn upstream_error(core: &Arc<Core>, source: &Remote, status: StatusCode) {
    core.record_media_failure(true, status.as_u16());
    if source.cache && source.active(core).await {
        notify_transient(core, &source.key, status);
    }
}

pub(super) enum Piece {
    Bytes(Reader),
    Plain(Upstream),
    SharedFailure(StatusCode),
    NonstandardRange,
}

pub(super) async fn piece(
    core: &Arc<Core>,
    source: &Remote,
    index: u64,
    generation: u64,
    first_request: Option<&str>,
) -> Result<Piece, StatusCode> {
    read_piece(core, source, index, generation, first_request, false).await
}

// Keep an unfinished intro during the footer's header wait, but yield it
// immediately to a real seek or a memory warning. Never cancel the footer.
async fn with_intro<T>(
    intro: Option<(Reader, tokio::sync::watch::Receiver<()>)>,
    request: impl Future<Output = T>,
) -> T {
    tokio::pin!(request);
    if let Some((reader, mut reclaim)) = intro {
        tokio::select! {
            result = &mut request => return result,
            _ = reclaim.changed() => drop(reader),
        }
    }
    request.await
}

async fn read_piece(
    core: &Arc<Core>,
    source: &Remote,
    index: u64,
    generation: u64,
    first_request: Option<&str>,
    after_probe: bool,
) -> Result<Piece, StatusCode> {
    let cache = &core.media.cache;
    let key = (source.key.clone(), index, generation);
    let gate = core.media.downloads.gate(&key);
    let audio = source.mime.is_some_and(|mime| mime.starts_with("audio/"));
    let mut waited = false;
    let (guard, reader, tail) = loop {
        let reader = gate.readers.subscribe();
        let guard = match gate.lock.clone().try_lock_owned() {
            Ok(guard) => guard,
            Err(_) => {
                // Don't wait on a speculative request that has no headers yet.
                if index == 0 {
                    core.media.prefetch.yield_to_playback(&source.key);
                }
                gate.lock.clone().lock_owned().await
            }
        };
        if !source.active(core).await {
            return Err(StatusCode::FORBIDDEN);
        }
        if let Some(reader) = core.media.downloads.current(&key) {
            return Ok(Piece::Bytes(reader));
        }
        if let Some(block) = cache.get(source.key.clone(), index).await {
            if !source.active(core).await {
                return Err(StatusCode::FORBIDDEN);
            }
            return Ok(Piece::Bytes(Reader::cached(block)));
        }
        if !source.cache || source.mime.is_none() {
            break (guard, reader, None);
        }
        let tail = if audio {
            seek::tail(core, &key, first_request).await
        } else {
            None
        };
        let span = tail.as_ref().map(seek::Tail::span);
        let Some((until, status)) = core.media.downloads.backoff.pending(&key, span) else {
            break (guard, reader, tail);
        };
        // One reader owns the next attempt. If that attempt also fails, its
        // peers share the status rather than queuing another entire delay.
        if waited {
            return Ok(Piece::SharedFailure(status));
        }
        drop((guard, reader, tail));
        tokio::time::sleep_until(until).await;
        waited = true;
        // Recheck authorization, active readers and disk before using a slot.
    };
    let permit = core.media.downloads.reserve().await;
    // Rejoin only once this request owns a slot. Never start a new intro.
    let intro = if after_probe {
        core.media
            .downloads
            .current(&(source.key.clone(), 0, generation))
            .map(|reader| (reader, permit.reclaim.clone()))
    } else {
        None
    };
    if !audio {
        return with_intro(intro, request_block(core, source, key, permit)).await;
    }
    let owner = core.clone();
    let resource = source.clone();
    let (send, reply) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let _guard = guard;
        let reclaim = permit.reclaim.clone();
        let request = async {
            if let Some(tail) = tail {
                let span = tail.span();
                let result = tail.read(&owner, &resource).await.inspect_err(|status| {
                    if transient(*status) {
                        owner
                            .media
                            .downloads
                            .backoff
                            .observe(&key, Some(span), *status);
                    }
                })?;
                if let Some(response) = result {
                    owner
                        .media
                        .downloads
                        .backoff
                        .observe(&key, Some(span), response.status());
                    return Ok(Piece::Plain(response));
                }
            }
            request_block(&owner, &resource, key, permit).await
        };
        tokio::select! {
            result = request => { let _ = send.send(result); }
            _ = gate.abandoned(reclaim, &resource) => {}
        }
    });
    let result = with_intro(intro, reply).await.map_err(|_| FAILED)?;
    drop(reader);
    result
}

pub(super) async fn request_block(
    core: &Arc<Core>,
    source: &Remote,
    key: download::Key,
    permit: download::Reservation,
) -> Result<Piece, StatusCode> {
    let offset = key.1 * BLOCK;
    let range = format!("bytes={offset}-{}", offset.saturating_add(BLOCK - 1));
    let track_failures = !permit.speculative && source.cache && source.mime.is_some();
    let response = if permit.speculative {
        // A warm-up skips non-audio responses without requesting playback recovery.
        fetch_inner(core, source, Some(&range), Method::GET, None).await
    } else {
        fetch(core, source, Some(&range), Method::GET).await
    };
    // A reset or timeout can happen before any HTTP response. Coalesce
    // reopens just like 503s, without penalizing auth or speculative reads.
    if track_failures {
        match &response {
            Err(status) if transient(*status) => {
                core.media.downloads.backoff.observe(&key, None, *status)
            }
            Ok(resp) if !resp.status().is_success() => {
                core.media
                    .downloads
                    .backoff
                    .observe(&key, None, resp.status())
            }
            _ => {}
        }
    }
    let resp = response?;
    let field = |name| resp.headers().get(name).and_then(|h| h.to_str().ok());
    let total = match resp.status() {
        StatusCode::PARTIAL_CONTENT => {
            // The shared download checks the actual body length and reports
            // a truncated block to listeners without replaying it as a seek.
            let Some((start, end, Some(total))) = content_range(&resp) else {
                return Ok(Piece::NonstandardRange);
            };
            if start != offset || end - start + 1 != BLOCK.min(total - start) {
                return Ok(Piece::NonstandardRange);
            }
            total
        }
        // A small object still fits a complete block if the server ignores Range.
        StatusCode::OK
            if key.1 == 0
                && resp
                    .content_length()
                    .is_some_and(|n| (1..=BLOCK).contains(&n)) =>
        {
            resp.content_length().unwrap()
        }
        _ => return Ok(Piece::Plain(resp)),
    };
    let tag = validator(&resp).to_owned();
    let mime = source.content_type(field(header::CONTENT_TYPE));
    if permit.speculative && !mime.starts_with("audio/") {
        // Don't prime a future track with a login page or another resource.
        return Ok(Piece::Plain(resp));
    }
    let header = Block {
        total,
        tag,
        mime,
        bytes: Bytes::new(),
    };
    Ok(Piece::Bytes(core.media.downloads.begin(
        core.clone(),
        source.clone(),
        key,
        header,
        resp,
        permit,
    )))
}

fn validator(response: &Upstream) -> &str {
    [header::ETAG, header::LAST_MODIFIED]
        .into_iter()
        .find_map(|key| response.headers().get(key)?.to_str().ok())
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
pub(super) async fn cached_block(
    core: &Arc<Core>,
    source: &Remote,
    index: u64,
    generation: u64,
) -> Option<Block> {
    let Piece::Bytes(reader) = piece(core, source, index, generation, None).await.ok()? else {
        return None;
    };
    let block = reader.complete().await?;
    source.active(core).await.then_some(block)
}

pub(super) async fn serve(
    core: Arc<Core>,
    source: Remote,
    range: Option<&str>,
    method: Method,
    native: bool,
) -> Response {
    match handle(core, source, range, method, native).await {
        Ok(resp) => resp,
        Err(status) => status.into_response(),
    }
}
async fn handle(
    core: Arc<Core>,
    source: Remote,
    range: Option<&str>,
    method: Method,
    native: bool,
) -> Result<Response, StatusCode> {
    let head = method == Method::HEAD;
    if source.scope.starts_with("voice-comic:") && source.scope.ends_with(":cover") {
        let token = source
            .token(&core)
            .await
            .map_err(|_| StatusCode::FORBIDDEN)?;
        let cached = if let Some(updates) = core.media.updates.get() {
            covers::cached_comic(&core, &source.url, &source.scope, |epoch| {
                updates.queue_comic(&core, &source, epoch);
            })
            .await
        } else {
            None
        };
        let (mime, data) = match cached {
            Some(image) => image,
            None => services::cover(&core, &source.url, token.as_deref(), &source.scope)
                .await
                .map_err(|_| FAILED)?,
        };
        source
            .token(&core)
            .await
            .map_err(|_| StatusCode::FORBIDDEN)?;
        return Response::builder()
            .header(header::CONTENT_TYPE, mime)
            .header(header::CONTENT_LENGTH, data.len())
            .body(if head {
                Body::empty()
            } else {
                Body::from(data)
            })
            .map_err(|_| FAILED);
    }
    if !source.cache {
        return Ok(direct(
            fetch(&core, &source, range, method).await?,
            head,
            core,
            source,
        ));
    }
    if !source.active(&core).await {
        return Err(StatusCode::FORBIDDEN);
    }
    let known = if head
        || range
            .and_then(|r| r.strip_prefix("bytes="))
            .is_some_and(|r| r.trim_start().starts_with('-'))
    {
        core.media.cache.info(source.key.clone()).await
    } else {
        None
    };
    if head {
        if let Some(Block { total, mime, .. }) = known {
            let Some(span) = Range::parse(range, total) else {
                return Ok(invalid_range(total));
            };
            return Ok(span.response(total, &mime, Body::empty()));
        }
        return relay_request(core, source, range, method, native).await;
    }
    let requested = range
        .and_then(|v| {
            v.strip_prefix("bytes=")?
                .trim()
                .split_once('-')?
                .0
                .parse::<u64>()
                .ok()
        })
        .or_else(|| Range::parse(range, known?.total).map(|span| span.start))
        .unwrap_or(0);
    let first_idx = requested / BLOCK;
    let epoch = core.media.cache.epoch();
    // AVPlayer and Media3 require the entire declared range, including a
    // seek starting near a cache boundary. A partial WebKit seek tail cannot
    // be returned as the complete response to those decoders.
    let first = match piece(
        &core,
        &source,
        first_idx,
        epoch,
        if native { None } else { range },
    )
    .await
    {
        Ok(Piece::Bytes(reader)) => reader,
        // Only our internal block probe requested a range. A zero-byte
        // resource can still answer the caller's plain GET.
        Ok(Piece::Plain(resp)) if range.is_none() && empty_probe(&resp) => {
            drop(resp);
            return relay_request(core, source, None, method, native).await;
        }
        Ok(Piece::Plain(resp)) => return Ok(bypass(resp, range, source, core, native)),
        Ok(Piece::SharedFailure(status)) => {
            let mut response = status.into_response();
            response
                .extensions_mut()
                .insert(FromServer { shared: true });
            return Ok(response);
        }
        // Replay a nonstandard 206, never a broken connection.
        Ok(Piece::NonstandardRange) => {
            return relay_request(core, source, range, method, native).await
        }
        Err(status) => return Err(status),
    };
    let total = first.header.total;
    let Some(span) = Range::parse(range, total) else {
        return Ok(invalid_range(total));
    };
    let mime = source.content_type(Some(&first.header.mime));
    // Only limit responses backed by seekable cached blocks. A server ignoring
    // Range must not be asked to resend the whole file once per window.
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let span = if native {
        span
    } else {
        span.webkit_window(range, total, &mime, head)
    };

    let start = span.start;
    let last = span.end;
    let tag = first.header.tag.clone();
    // A cold suffix request may have probed block zero just to learn the
    // length. Release that reader before competing for the final transfer slot.
    let mut first = (first_idx == start / BLOCK).then_some(first);
    let data = async_stream::stream! {
        'blocks: for index in start / BLOCK..=last / BLOCK {
            let mut reader = if let Some(reader) = first.take() {
                reader
            } else {
                let after_probe = index == start / BLOCK && first_idx != index;
                match read_piece(&core, &source, index, epoch, None, after_probe).await {
                    Ok(Piece::Bytes(b)) if b.header.total == total && b.header.tag == tag => b,
                    other => {
                        match other {
                            Ok(Piece::Plain(resp)) => upstream_error(&core, &source, resp.status()).await,
                            Ok(Piece::SharedFailure(status)) => notify_transient(&core, &source.key, status),
                            Err(code) if code.is_server_error() => upstream_error(&core, &source, code).await,
                            Err(code) => core.record_media_failure(false, code.as_u16()),
                            _ => core.record_media_failure(true, FAILED.as_u16()),
                        }
                        yield Err(Error::new(ErrorKind::UnexpectedEof, "媒体已更新或分段不可用"));
                        break;
                    }
                }
            };
            let mut from = start.saturating_sub(index * BLOCK) as usize;
            let to = ((last - index * BLOCK) + 1).min(BLOCK) as usize;
            while from < to {
                match reader.read(from, to).await {
                    Ok(chunk) if source.active(&core).await => {
                        from += chunk.len();
                        yield Ok(chunk);
                    }
                    failed => {
                        // The download records the 502/504 once. Only a real
                        // listener should trigger recovery, never a warm-up.
                        if failed.is_err() && source.active(&core).await {
                            notify_transient(&core, &source.key, FAILED);
                        }
                        yield Err(Error::new(ErrorKind::UnexpectedEof, "媒体分段传输中断"));
                        break 'blocks;
                    }
                }
            }
        }
    };
    Ok(span.response(total, &mime, Body::from_stream(data)))
}
