//! Card previews and original cover requests share verified source bytes.
//! Audio, range requests and full-size gallery files keep the streaming path.
use super::*;
use crate::services::covers;
use axum::body::Bytes;
use image::ImageFormat;
use std::time::{Duration, Instant};

const MAX_INPUT: u64 = 6 << 20;
const TTL: Duration = Duration::from_secs(90);

pub(super) fn is_cover(source: &Remote) -> bool {
    source.token.is_none()
        && source
            .url
            .split(['?', '#'])
            .next()
            .is_some_and(|path| path.contains("/api/cover/"))
}

// Never persist a response requiring revalidation. An explicit shorter max-age
// applies to the on-disk copy as well, including time already spent in a CDN.
fn lifetime(headers: &HeaderMap) -> Option<i64> {
    if headers.contains_key(header::PRAGMA) {
        return None;
    }
    let mut seconds = covers::TTL_MS / 1000;
    let mut max_age = false;
    for value in headers.get_all(header::CACHE_CONTROL) {
        for rule in value.to_str().ok()?.split(',') {
            let rule = rule.trim().to_ascii_lowercase();
            let (name, arg) = rule.split_once('=').unwrap_or((&rule, ""));
            match name.trim() {
                "no-store" | "no-cache" => return None,
                "max-age" => {
                    max_age = true;
                    seconds = seconds.min(arg.trim().trim_matches('"').parse::<u32>().ok()? as i64)
                }
                _ => (),
            }
        }
    }
    if !max_age && headers.contains_key(header::EXPIRES) {
        return None;
    }
    if let Some(age) = headers.get(header::AGE) {
        seconds -= age.to_str().ok()?.parse::<u32>().ok()? as i64;
    }
    (seconds > 0).then_some(seconds * 1000)
}

pub(super) async fn serve(
    core: Arc<Core>,
    source: Remote,
    preview: bool,
) -> Result<Response, StatusCode> {
    let started = Instant::now();
    let previews = &core.media.thumbnails;
    let key = thumbnail::Key::Remote(source.key.clone());
    if !source.active(&core).await {
        return Err(StatusCode::FORBIDDEN);
    }
    if preview {
        if let Some(bytes) = previews.get(&key, TTL) {
            return image_response(bytes, ImageFormat::Jpeg);
        }
    }
    let epoch = covers::generation(&core);
    // The gateway key includes the authorized scope and exact upstream URL.
    // A card, player and detail may all open the same cover on launch.
    let disk_key = is_cover(&source)
        .then(|| <[u8; 32]>::from(Sha256::digest(format!("cover:{}", source.key))));
    let _guard = match &disk_key {
        Some(k) => Some(covers::lock(&core, k).await),
        None => None,
    };
    let saved = match disk_key {
        Some(k) => covers::read(&core, k).await,
        None => None,
    };
    let from_disk = saved.is_some();
    let (data, format, persist, remember, permit) = if let Some((data, remaining)) = saved {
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
    } else {
        // Don't occupy a decoder slot waiting for the server's first byte.
        let mut resp = stream::fetch(&core, &source, None, Method::GET).await?;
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
        let persist = disk_key.zip(cache_for);
        let Some((size, format)) = resp.content_length().zip(format).filter(|(size, format)| {
            resp.status() == StatusCode::OK
                && (1..=MAX_INPUT).contains(size)
                && ((preview && *format == ImageFormat::Jpeg)
                    || (persist.is_some()
                        && matches!(
                            format,
                            ImageFormat::Jpeg
                                | ImageFormat::Png
                                | ImageFormat::WebP
                                | ImageFormat::Gif
                        )))
        }) else {
            return Ok(stream::direct(resp, false, core.clone(), source));
        };
        let permit = previews
            .acquire()
            .await
            .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
        let mut data = Vec::with_capacity(size as usize);
        while let Some(part) = stream::chunk(&core, &source, &mut resp).await? {
            if data.len() + part.len() > size as usize {
                return Err(StatusCode::BAD_GATEWAY);
            }
            data.extend_from_slice(&part);
        }
        if data.len() != size as usize {
            return Err(StatusCode::BAD_GATEWAY);
        }
        (
            data,
            format,
            persist,
            cache_for.is_some_and(|ms| ms >= TTL.as_millis() as i64),
            permit,
        )
    };
    let (bytes, original, verified) = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let small = (preview && format == ImageFormat::Jpeg)
            .then(|| thumbnail::decode(data.as_slice()))
            .flatten();
        let verified = from_disk
            || ((persist.is_some() || remember)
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
    if let Some((id, ttl)) = persist.filter(|_| verified) {
        covers::save(
            &core,
            id,
            original,
            ttl - started.elapsed().as_millis() as i64,
            epoch,
        )
        .await;
        if !source.active(&core).await {
            return Err(StatusCode::FORBIDDEN);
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
    fn cover_cache_honors_server_age_and_revalidation() {
        let mut headers = HeaderMap::new();
        assert_eq!(lifetime(&headers), Some(covers::TTL_MS));
        headers.insert(
            header::CACHE_CONTROL,
            "private, max-age=120".parse().unwrap(),
        );
        headers.insert(header::AGE, "25".parse().unwrap());
        assert_eq!(lifetime(&headers), Some(95_000));
        for rule in [
            "no-cache",
            "NO-STORE",
            "max-age=0",
            "max-age=bad",
            "max-age=25",
        ] {
            let mut copy = headers.clone();
            copy.append(header::CACHE_CONTROL, rule.parse().unwrap());
            assert_eq!(lifetime(&copy), None);
        }
    }
}
