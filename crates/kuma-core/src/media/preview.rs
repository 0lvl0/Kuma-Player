//! Covers and gallery attachments share verified source bytes with previews.
//! Audio, range requests and oversized originals keep the streaming path.
use super::*;
use crate::services::covers;
use axum::body::Bytes;
use image::ImageFormat;
use std::time::{Duration, Instant};

const MAX_COVER: u64 = 6 << 20;
const MAX_ATTACHMENT: u64 = 12 << 20;
const TTL: Duration = Duration::from_secs(90);

// The authenticated WebView route identifies images even for opaque track
// URLs. Never infer an attachment from a client-selected filename or suffix.
pub(super) fn image_limit(source: &Remote) -> Option<u64> {
    if source.cache || source.token.is_some() || !source.scope.starts_with("kikoeru:") {
        return None;
    }
    if source.url.split(['?', '#']).next()?.contains("/api/cover/") {
        return Some(MAX_COVER);
    }
    (source.native_stop.is_none() && source.mime.is_none() && !source.key.is_empty())
        .then_some(MAX_ATTACHMENT)
}

// None forbids storage. Zero means a copy must be checked before it can
// be considered fresh. A CDN's Age reduces the origin lifetime.
fn lifetime(headers: &HeaderMap) -> Option<i64> {
    if headers.contains_key(header::PRAGMA) {
        return None;
    }
    let mut max_age = None;
    let mut revalidate = false;
    for value in headers.get_all(header::CACHE_CONTROL) {
        for rule in value.to_str().ok()?.split(',') {
            let rule = rule.trim().to_ascii_lowercase();
            let (name, arg) = rule.split_once('=').unwrap_or((&rule, ""));
            match name.trim() {
                "no-store" => return None,
                "no-cache" => revalidate = true,
                "max-age" => {
                    let seconds = arg.trim().trim_matches('"').parse::<u32>().ok()?;
                    max_age = Some(seconds.min(max_age.unwrap_or(seconds)));
                }
                _ => (),
            }
        }
    }
    if revalidate {
        return Some(0);
    }
    let age = match headers.get(header::AGE) {
        Some(age) => age.to_str().ok()?.parse::<u32>().ok()?,
        None => 0,
    };
    let seconds = match max_age {
        Some(seconds) => seconds,
        None if headers.contains_key(header::EXPIRES) => return None,
        None => (covers::TTL_MS / 1000) as u32,
    };
    Some(covers::TTL_MS.min(i64::from(seconds.saturating_sub(age)) * 1000))
}

enum Store {
    Fresh([u8; 32], i64),
    Conditional([u8; 32], covers::Validator),
    Snapshot([u8; 32]),
}

fn validator(resp: &reqwest::Response) -> Option<covers::Validator> {
    // A redirected representation cannot be validated on the first hop.
    if resp.extensions().get::<stream::Redirected>().is_some() {
        return None;
    }
    let mut tags = resp.headers().get_all(header::ETAG).iter();
    let etag = tags.next()?.to_str().ok()?;
    if tags.next().is_some() || !covers::valid_etag(etag) {
        return None;
    }
    Some(covers::Validator {
        target: Sha256::digest(resp.url().as_str().as_bytes()).into(),
        etag: etag.to_owned(),
    })
}

enum Input {
    Cached(Vec<u8>, i64),
    Upstream(reqwest::Response),
}

async fn load_cover(
    core: &Arc<Core>,
    source: &Remote,
    fresh: [u8; 32],
    conditional: [u8; 32],
    epoch: u64,
    checking: bool,
) -> Result<Input, StatusCode> {
    if let Some((data, remaining)) = covers::read(core, fresh).await {
        return Ok(Input::Cached(data, remaining));
    }
    let stored = covers::read_conditional(core, conditional).await;
    if !checking {
        if let Some(updates) = core.media.updates.get() {
            if let Some((data, _)) = stored {
                updates.queue(core, source, &data, epoch);
                return Ok(Input::Cached(data, 0));
            }
        }
    } else if stored.is_none() || covers::generation(core) != epoch {
        return Err(StatusCode::GONE);
    }
    let validator = stored.as_ref().and_then(|(_, tag)| tag.as_ref());
    let resp = stream::fetch_cover(core, source, validator).await?;
    if stored.is_some()
        && ((matches!(resp.status(), StatusCode::OK | StatusCode::NOT_MODIFIED)
            && lifetime(resp.headers()).is_none())
            || (resp.status() == StatusCode::OK && !checking)
            || matches!(
                resp.status(),
                StatusCode::NOT_FOUND
                    | StatusCode::GONE
                    | StatusCode::FORBIDDEN
                    | StatusCode::UNAUTHORIZED
            ))
    {
        covers::discard(core, conditional, epoch).await;
    }
    if resp.status() == StatusCode::NOT_MODIFIED {
        // The stream layer verified the exact target and ETag. Do not turn
        // a 304 without explicit freshness into a day of unchecked reuse.
        let (data, _) = stored.ok_or(StatusCode::BAD_GATEWAY)?;
        return Ok(Input::Cached(data, 0));
    }
    Ok(Input::Upstream(resp))
}

pub(super) async fn serve(
    core: Arc<Core>,
    source: Remote,
    preview: bool,
) -> Result<Response, StatusCode> {
    serve_inner(core, source, preview, None).await
}

pub(super) async fn serve_inner(
    core: Arc<Core>,
    source: Remote,
    preview: bool,
    check: Option<refresh::Check>,
) -> Result<Response, StatusCode> {
    let started = Instant::now();
    let previews = &core.media.thumbnails;
    let key = thumbnail::Key::Remote(source.key.clone());
    if !source.active(&core).await {
        return Err(StatusCode::FORBIDDEN);
    }
    if !preview && check.is_none() {
        if let Some(reply) = core
            .media
            .updates
            .get()
            .and_then(|u| u.take(&source.key, covers::generation(&core)))
        {
            return Ok(reply);
        }
    }
    if preview {
        if let Some(bytes) = previews.get(&key, TTL) {
            return image_response(bytes, ImageFormat::Jpeg);
        }
    }
    let epoch = check.map_or_else(|| covers::generation(&core), |c| c.epoch);
    // The gateway key includes the authorized scope and exact upstream URL.
    // A card, player and detail may all open the same cover on launch.
    let limit = image_limit(&source);
    let disk_key = limit.map(|_| <[u8; 32]>::from(Sha256::digest(format!("cover:{}", source.key))));
    // The refresh queue already coalesces one check per image. A slow
    // connection must never hold the lock needed by a second display.
    let _guard = match disk_key.as_ref().filter(|_| check.is_none()) {
        Some(k) => Some(covers::lock(&core, k).await),
        None => None,
    };
    // Keep conditional entries out of the key space read by older clients.
    let conditional =
        disk_key.map(|_| Sha256::digest(format!("cover:conditional:v1:{}", source.key)).into());
    let input = match disk_key.zip(conditional) {
        Some((k, candidate)) => {
            load_cover(&core, &source, k, candidate, epoch, check.is_some()).await?
        }
        None => Input::Upstream(stream::fetch(&core, &source, None, Method::GET).await?),
    };
    let from_disk = matches!(input, Input::Cached(..));
    let (data, format, persist, remember, permit) = match input {
        Input::Cached(data, remaining) => {
            let format = image::guess_format(&data).map_err(|_| StatusCode::BAD_GATEWAY)?;
            if !source.active(&core).await {
                return Err(StatusCode::FORBIDDEN);
            }
            if !preview || format != ImageFormat::Jpeg {
                return image_response(data.into(), format);
            }
            let permit = previews
                .acquire()
                .await
                .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
            (
                data,
                format,
                None,
                remaining >= TTL.as_millis() as i64,
                permit,
            )
        }
        Input::Upstream(mut resp) => {
            let kind = resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .split(';')
                .next()
                .unwrap_or_default()
                .trim();
            let format = ImageFormat::from_mime_type(kind.to_ascii_lowercase());
            let cache_for = lifetime(resp.headers());
            let persist = match (disk_key, conditional, cache_for) {
                (_, Some(id), Some(0)) => validator(&resp)
                    .map(|tag| Store::Conditional(id, tag))
                    .or_else(|| core.media.updates.get().map(|_| Store::Snapshot(id))),
                (Some(id), _, Some(ms)) if ms > 0 => Some(Store::Fresh(id, ms)),
                _ => None,
            };
            let sniff = limit.is_some()
                && (!resp.headers().contains_key(header::CONTENT_TYPE)
                    || kind.eq_ignore_ascii_case("application/octet-stream")
                    || kind.eq_ignore_ascii_case("binary/octet-stream"));
            let size = resp.content_length();
            let max = limit.unwrap_or(MAX_COVER);
            if resp.status() != StatusCode::OK
                || resp.headers().contains_key(header::CONTENT_RANGE)
                || size.is_some_and(|n| n == 0 || n > max)
                || (!sniff && !format.is_some_and(cache_format))
                || (persist.is_none() && !(preview && (sniff || format == Some(ImageFormat::Jpeg))))
            {
                return Ok(stream::direct(resp, false, core.clone(), source));
            }
            // The background queue already bounds transfer concurrency.
            // Keep the mobile decoder slots free for immediate disk hits.
            let permit = if check.is_none() {
                Some(
                    previews
                        .acquire()
                        .await
                        .ok_or(StatusCode::SERVICE_UNAVAILABLE)?,
                )
            } else {
                None
            };
            let mut data = Vec::with_capacity(size.unwrap_or_default() as usize);
            let mut format = format;
            while let Some(part) = stream::chunk(&core, &source, &mut resp).await? {
                if part.len() > max as usize - data.len() {
                    return continue_stream(&core, source, resp, data, part).await;
                }
                data.extend_from_slice(&part);
                // 12 bytes cover the longest supported signature (RIFF … WEBP).
                // Never infer a type from a filename or override an explicit MIME.
                if format.is_none() && data.len() >= 12 {
                    format = image::guess_format(&data).ok().filter(|f| cache_format(*f));
                    if format.is_none() {
                        return continue_stream(&core, source, resp, data, Bytes::new()).await;
                    }
                }
            }
            if size.is_some_and(|size| data.len() as u64 != size) {
                return Err(StatusCode::BAD_GATEWAY);
            }
            let Some(format) = format else {
                return continue_stream(&core, source, resp, data, Bytes::new()).await;
            };
            let permit = match permit {
                Some(slot) => slot,
                None => previews
                    .acquire()
                    .await
                    .ok_or(StatusCode::SERVICE_UNAVAILABLE)?,
            };
            (
                data,
                format,
                persist,
                cache_for.is_some_and(|ms| ms >= TTL.as_millis() as i64),
                permit,
            )
        }
    };
    let cacheable = persist.is_some() || remember;
    let (bytes, original, verified) = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let small = (preview && format == ImageFormat::Jpeg)
            .then(|| thumbnail::decode(data.as_slice()))
            .flatten();
        let verified = from_disk
            || (cacheable
                && covers::complete(&data, format)
                && (small.is_some() || covers::decodable(&data, format)));
        let original = Bytes::from(data);
        (
            small.unwrap_or_else(|| original.clone()),
            original,
            verified,
        )
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if !source.active(&core).await {
        return Err(StatusCode::FORBIDDEN);
    }
    if let Some(store) = persist.filter(|_| verified) {
        let changed = check.is_some_and(|c| Sha256::digest(&original).as_slice() != c.previous);
        let saved = match store {
            Store::Fresh(id, ttl) => {
                let ok = covers::save(
                    &core,
                    id,
                    original,
                    ttl - started.elapsed().as_millis() as i64,
                    epoch,
                )
                .await;
                if ok && check.is_some() {
                    if let Some(previous) = conditional {
                        covers::discard(&core, previous, epoch).await;
                    }
                }
                ok
            }
            Store::Conditional(id, validator) => {
                covers::save_conditional(&core, id, original, validator, epoch).await
            }
            Store::Snapshot(id) => covers::save(&core, id, original, covers::TTL_MS, epoch).await,
        };
        if !source.active(&core).await || covers::generation(&core) != epoch {
            return Err(StatusCode::FORBIDDEN);
        }
        if let Some(updates) = core.media.updates.get() {
            updates.fetched(&source.key, epoch);
            if saved && changed {
                core.emit("mediaCache:imageChanged", json!(source.key));
            }
        }
    }
    if preview
        && remember
        && verified
        && format == ImageFormat::Jpeg
        && bytes.len() <= 512 * 1024
        && bytes.starts_with(&[0xff, 0xd8])
    {
        previews.save(key, bytes.clone(), started);
    }
    image_response(bytes, format)
}

fn cache_format(format: ImageFormat) -> bool {
    matches!(
        format,
        ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP | ImageFormat::Gif
    )
}

// Keep the same upstream GET for oversized chunked images and opaque files.
// The tail remains subject to the gateway's normal account and failure checks.
async fn continue_stream(
    core: &Arc<Core>,
    source: Remote,
    resp: reqwest::Response,
    prefix: Vec<u8>,
    part: Bytes,
) -> Result<Response, StatusCode> {
    use futures_util::{stream::iter, StreamExt};
    if !source.active(core).await {
        return Err(StatusCode::FORBIDDEN);
    }
    let buffered = [Bytes::from(prefix), part]
        .into_iter()
        .filter(|bytes| !bytes.is_empty())
        .map(Ok);
    Ok(stream::direct(resp, false, core.clone(), source)
        .map(|tail| Body::from_stream(iter(buffered).chain(tail.into_data_stream()))))
}

fn image_response(bytes: Bytes, format: ImageFormat) -> Result<Response, StatusCode> {
    Response::builder()
        .header(header::CONTENT_TYPE, format.to_mime_type())
        .header(header::CONTENT_LENGTH, bytes.len())
        .body(Body::from(bytes))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_limits_apply_only_to_webview_image_handles() {
        let remote = |url, cache| Remote::from_track(url, "kikoeru:test", cache, &Value::Null);
        let path = "https://example.invalid/api/stream/42?redirect=/api/cover/1";
        let mut image = remote(path, false);
        assert_eq!(image_limit(&image), Some(12 << 20));
        assert_eq!(image_limit(&remote(path, true)), None);
        assert_eq!(
            image_limit(&remote("https://example.invalid/file.mp3", false)),
            None
        );
        image.token = Some("test".into());
        assert_eq!(image_limit(&image), None);
        image.token = None;
        image.native_stop = Some(tokio::sync::watch::channel(()).1);
        assert_eq!(image_limit(&image), None);
        image.url = "https://example.invalid/api/cover/42".into();
        assert_eq!(image_limit(&image), Some(6 << 20));
        image.scope = "voice-comic:test".into();
        assert_eq!(image_limit(&image), None);
    }

    #[test]
    fn cover_cache_honors_server_age_and_revalidation() {
        let mut headers = HeaderMap::new();
        assert_eq!(lifetime(&headers), Some(covers::TTL_MS));
        headers.insert(
            header::CACHE_CONTROL,
            "private, max-age=120".parse().unwrap(),
        );
        headers.insert(header::AGE, "25".parse().unwrap());
        assert_eq!(lifetime(&headers), Some(95_000));
        for rule in ["no-cache", "max-age=0", "max-age=25"] {
            let mut copy = headers.clone();
            copy.append(header::CACHE_CONTROL, rule.parse().unwrap());
            assert_eq!(lifetime(&copy), Some(0));
        }
        for rule in ["NO-STORE", "max-age=bad", "max-age=0, no-store"] {
            let mut copy = headers.clone();
            copy.append(header::CACHE_CONTROL, rule.parse().unwrap());
            assert_eq!(lifetime(&copy), None);
        }
        headers.insert(
            header::CACHE_CONTROL,
            "public, max-age=604800".parse().unwrap(),
        );
        headers.insert(header::AGE, "305773".parse().unwrap());
        assert_eq!(lifetime(&headers), Some(covers::TTL_MS));
    }
}
