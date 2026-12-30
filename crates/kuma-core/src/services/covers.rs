//! Fetch complete, verified images before handing them to the WebView.
//! Keep thumbnail storage independent of the media block cache and library.
use super::comic;
use crate::Core;
use axum::body::Bytes;
use chrono::Utc;
use image::{codecs::jpeg::JpegEncoder, ImageFormat, ImageReader};
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::{
    io::Cursor,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{
    sync::{Mutex as AsyncMutex, Semaphore},
    task::spawn_blocking,
    time::timeout,
};

const FAILURE: &str = "漫画封面读取失败，请稍后重试。";
const IMAGE_LIMIT: usize = 12 * 1024 * 1024;
const MOBILE: bool = cfg!(any(target_os = "ios", target_os = "android"));
const DECODE_LIMIT: u64 = if MOBILE { 48 << 20 } else { 96 << 20 };
const CACHE_LIMIT: u64 = 256 * 1024 * 1024;
pub(crate) const TTL_MS: i64 = 24 * 60 * 60 * 1000;
const IDLE: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub(crate) struct Validator {
    pub target: [u8; 32],
    pub etag: String,
}

// A single opaque entity tag only. Never turn a list or a wildcard from
// a server (or a damaged cache) into a conditional request.
pub(crate) fn valid_etag(value: &str) -> bool {
    let tag = value.strip_prefix("W/").unwrap_or(value);
    value.len() <= 512
        && tag
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .is_some_and(|s| s.bytes().all(|b| matches!(b, b'!' | b'#'..=b'~')))
}

impl Validator {
    // Bind the image and tag to the same scoped key and destination. Legacy
    // readers checking only the image digest must never treat this as fresh.
    fn digest(&self, key: &[u8; 32], image: &[u8]) -> [u8; 32] {
        Sha256::new()
            .chain_update(key)
            .chain_update(self.target)
            .chain_update(self.etag.as_bytes())
            .chain_update([0])
            .chain_update(image)
            .finalize()
            .into()
    }
}

pub(super) struct Cache {
    entries: Arc<Mutex<Option<Connection>>>,
    generation: Arc<AtomicU64>,
    permits: Arc<Semaphore>,
    locks: [AsyncMutex<()>; 64],
}

impl Default for Cache {
    fn default() -> Self {
        Self {
            entries: Default::default(),
            generation: Default::default(),
            permits: Arc::new(Semaphore::new(if MOBILE { 2 } else { 4 })),
            locks: std::array::from_fn(|_| AsyncMutex::new(())),
        }
    }
}

// All covers share one byte budget. URLs and account identities stay out of SQLite.
pub(crate) fn generation(core: &Core) -> u64 {
    core.services.covers.generation.load(Ordering::Acquire)
}

pub(crate) async fn lock<'a>(core: &'a Core, key: &[u8; 32]) -> tokio::sync::MutexGuard<'a, ()> {
    let locks = &core.services.covers.locks;
    locks[key[0] as usize % locks.len()].lock().await
}

// Keep the original store and its expiry index so upgrades retain comic art.
async fn with_store<T: Send + 'static>(
    core: &Core,
    run: impl FnOnce(&mut Connection, &AtomicU64) -> Option<T> + Send + 'static,
) -> Option<T> {
    let current = core.services.covers.generation.clone();
    let path = core.data_dir.join("voice-comic-covers.sqlite");
    let connection = core.services.covers.entries.clone();
    spawn_blocking(move || {
        let mut guard = connection.lock().ok()?;
        if guard.is_none() {
            let db = Connection::open(path).ok()?;
            db.execute_batch(
                "PRAGMA auto_vacuum=FULL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
                 CREATE TABLE IF NOT EXISTS covers (
                     id BLOB PRIMARY KEY, created INTEGER NOT NULL, image BLOB NOT NULL, digest BLOB NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS covers_age ON covers(created);
                 CREATE TABLE IF NOT EXISTS cover_validators (
                     id BLOB PRIMARY KEY, target BLOB NOT NULL, etag TEXT NOT NULL
                 );
                 CREATE TRIGGER IF NOT EXISTS cover_validator_remove AFTER DELETE ON covers BEGIN
                     DELETE FROM cover_validators WHERE id=old.id; END;
                 CREATE TEMP TABLE cover_usage AS SELECT coalesce(sum(length(image)),0) AS bytes FROM covers;
                 CREATE TEMP TRIGGER cover_add AFTER INSERT ON main.covers BEGIN
                     UPDATE cover_usage SET bytes=bytes+length(new.image); END;
                 CREATE TEMP TRIGGER cover_remove AFTER DELETE ON main.covers BEGIN
                     UPDATE cover_usage SET bytes=bytes-length(old.image); END;"
            ).ok()?;
            *guard = Some(db);
        }
        run(guard.as_mut()?, &current)
    }).await.ok().flatten()
}

pub(crate) async fn clear(core: &Core) -> Result<(), String> {
    with_store(core, |db, current| {
        current.fetch_add(1, Ordering::AcqRel);
        db.execute("DELETE FROM covers", []).ok()
    })
    .await
    .map(|_| ())
    .ok_or_else(|| "封面缓存清理失败。".into())
}

pub(crate) async fn read(core: &Core, key: [u8; 32]) -> Option<(Vec<u8>, i64)> {
    with_store(core, move |db, _| {
        let now = Utc::now().timestamp_millis();
        let (bytes, digest, created): (Vec<u8>,Vec<u8>,i64) = db.query_row(
            "SELECT image,digest,created FROM covers WHERE id=? AND created>? AND created<=? AND length(image)<=?",
            params![key.as_slice(),now-TTL_MS,now+60_000,IMAGE_LIMIT],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))
        ).optional().ok()??;
        (Sha256::digest(&bytes).as_slice() == digest && complete(&bytes,image::guess_format(&bytes).ok()?))
            .then_some((bytes, created + TTL_MS - now))
    }).await
}

pub(crate) async fn save(core: &Core, key: [u8; 32], bytes: Bytes, ttl: i64, epoch: u64) -> bool {
    save_entry(core, key, bytes, ttl, epoch, None).await
}

pub(crate) async fn discard(core: &Core, key: [u8; 32], epoch: u64) {
    with_store(core, move |db, current| {
        if current.load(Ordering::Acquire) != epoch {
            return None;
        }
        db.execute("DELETE FROM covers WHERE id=?", [key.as_slice()])
            .ok()
    })
    .await;
}

// Never treat a provisional display copy as a fresh HTTP response. When
// there is no ETag, the next check must compare a complete new response.
pub(crate) async fn read_conditional(
    core: &Core,
    key: [u8; 32],
) -> Option<(Vec<u8>, Option<Validator>)> {
    with_store(core, move |db, _| {
        let now = Utc::now().timestamp_millis();
        let (bytes, digest, validator): (Vec<u8>, [u8; 32], Option<Validator>) = db
            .query_row(
                "SELECT image,digest,target,etag FROM covers LEFT JOIN cover_validators USING(id)
                 WHERE id=? AND created>? AND created<=? AND length(image)<=?
                   AND (target IS NULL OR (length(target)=32 AND length(CAST(etag AS BLOB))<=512))",
                params![key.as_slice(), now - TTL_MS, now + 60_000, IMAGE_LIMIT],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        match r.get(2)? {
                            Some(target) => Some(Validator {
                                target,
                                etag: r.get(3)?,
                            }),
                            None => None,
                        },
                    ))
                },
            )
            .ok()?;
        let valid = match &validator {
            Some(tag) => valid_etag(&tag.etag) && tag.digest(&key, &bytes) == digest,
            None => Sha256::digest(&bytes).as_slice() == digest,
        };
        (valid && complete(&bytes, image::guess_format(&bytes).ok()?)).then_some((bytes, validator))
    })
    .await
}

pub(crate) async fn save_conditional(
    core: &Core,
    key: [u8; 32],
    bytes: Bytes,
    validator: Validator,
    epoch: u64,
) -> bool {
    valid_etag(&validator.etag)
        && bytes.len() <= IMAGE_LIMIT
        && save_entry(core, key, bytes, TTL_MS, epoch, Some(validator)).await
}

async fn save_entry(
    core: &Core,
    key: [u8; 32],
    bytes: Bytes,
    ttl: i64,
    epoch: u64,
    validator: Option<Validator>,
) -> bool {
    with_store(core, move |db, current| {
        if current.load(Ordering::Acquire) != epoch || ttl <= 0 {
            return None;
        }
        let now = Utc::now().timestamp_millis();
        // The existing index expires at created + TTL_MS. Shorter server
        // lifetimes expire (and are evicted) earlier without a schema change.
        let created = now - (TTL_MS - ttl.min(TTL_MS));
        let tx = db.transaction().ok()?;
        tx.execute(
            "DELETE FROM covers WHERE created<=? OR created>?",
            params![now - TTL_MS, now + 60_000],
        )
        .ok()?;
        // REPLACE can bypass delete triggers. Keep the connection-local
        // counter in the same transaction as replacement and eviction.
        tx.execute("DELETE FROM covers WHERE id=?", [key.as_slice()])
            .ok()?;
        let digest = match validator {
            Some(v) => {
                tx.execute(
                    "INSERT INTO cover_validators (id,target,etag) VALUES (?,?,?)",
                    params![key.as_slice(), v.target.as_slice(), &v.etag],
                )
                .ok()?;
                v.digest(&key, &bytes)
            }
            None => Sha256::digest(&bytes).into(),
        };
        tx.execute(
            "INSERT INTO covers VALUES (?,?,?,?)",
            params![key.as_slice(), created, bytes.as_ref(), digest.as_slice()],
        )
        .ok()?;
        let mut size: u64 = tx
            .query_row("SELECT bytes FROM cover_usage", [], |r| r.get(0))
            .ok()?;
        while size > CACHE_LIMIT {
            let (id, len): (i64, u64) = tx
                .query_row(
                    "SELECT rowid,length(image) FROM covers ORDER BY created,rowid LIMIT 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .ok()?;
            tx.execute("DELETE FROM covers WHERE rowid=?", [id]).ok()?;
            size = size.saturating_sub(len);
        }
        tx.commit().ok()
    })
    .await
    .is_some()
}

pub(crate) fn complete(data: &[u8], format: ImageFormat) -> bool {
    if image::guess_format(data).ok() != Some(format) {
        return false;
    }
    match format {
        ImageFormat::Jpeg => data
            .iter()
            .rposition(|&b| b != 0)
            .is_some_and(|end| data.len() - end <= 4097 && data[..=end].ends_with(&[255, 217])),
        ImageFormat::Png => data.ends_with(b"\x00\x00\x00\x00IEND\xae\x42\x60\x82"),
        ImageFormat::Gif => data.last() == Some(&0x3b),
        ImageFormat::WebP if data.len() >= 12 => {
            u32::from_le_bytes([data[4], data[5], data[6], data[7]]) as u64 + 8 == data.len() as u64
        }
        _ => false,
    }
}

fn limited_reader(bytes: &[u8], format: ImageFormat, budget: u64) -> ImageReader<Cursor<&[u8]>> {
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(budget);
    limits.max_image_width = Some(30_000);
    limits.max_image_height = Some(30_000);
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits);
    reader
}

pub(crate) fn decodable(bytes: &[u8], format: ImageFormat) -> bool {
    limited_reader(bytes, format, DECODE_LIMIT).decode().is_ok()
}

fn thumbnail(bytes: Vec<u8>, format: ImageFormat) -> Option<Vec<u8>> {
    if !complete(&bytes, format) {
        return None;
    }
    let (width, height) = limited_reader(&bytes, format, DECODE_LIMIT)
        .into_dimensions()
        .ok()?;
    if width == 0
        || height == 0
        || width.max(height) > 30_000
        || width as u64 * height as u64 > 40_000_000
    {
        return None;
    }
    let image = if format == ImageFormat::Jpeg && width.max(height) >= 1920 {
        crate::media::scaled_jpeg(bytes.as_slice(), 960)
            .map(|(image, _)| image)
            .or_else(|| {
                limited_reader(&bytes, format, DECODE_LIMIT.min(24 << 20))
                    .decode()
                    .ok()
            })?
    } else {
        limited_reader(&bytes, format, DECODE_LIMIT).decode().ok()?
    };
    let small = if image.width().max(image.height()) > 960 {
        image.thumbnail(960, 960)
    } else {
        image
    };
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 82)
        .encode_image(&small.into_rgb8())
        .ok()?;
    Some(jpeg)
}

async fn download(
    mut response: reqwest::Response,
    permit: tokio::sync::OwnedSemaphorePermit,
) -> Option<Vec<u8>> {
    let expected = response.content_length();
    if response.status() != 200 || expected.is_some_and(|n| n > IMAGE_LIMIT as u64) {
        return None;
    }
    let mime = response
        .headers()
        .get("content-type")?
        .to_str()
        .ok()?
        .split(';')
        .next()?
        .trim()
        .to_ascii_lowercase();
    let format = match mime.as_str() {
        "image/jpeg" => ImageFormat::Jpeg,
        "image/png" => ImageFormat::Png,
        "image/gif" => ImageFormat::Gif,
        "image/webp" => ImageFormat::WebP,
        _ => return None,
    };
    let mut bytes = Vec::new();
    timeout(Duration::from_secs(120), async {
        while let Some(chunk) = timeout(IDLE, response.chunk()).await.ok()?.ok()? {
            if bytes.len() + chunk.len() > IMAGE_LIMIT {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        Some(())
    })
    .await
    .ok()??;
    if expected.is_some_and(|n| n != bytes.len() as u64) {
        return None;
    }
    spawn_blocking(move || {
        // Cancelling the HTTP reader cannot abort a running decoder.
        let _permit = permit;
        thumbnail(bytes, format)
    })
    .await
    .ok()?
}

pub async fn cover(
    core: &Arc<Core>,
    url: &str,
    token: Option<&str>,
    scope: &str,
) -> Result<(String, Vec<u8>), String> {
    let session = core.blocking(comic::session).await?;
    let valid_path = url
        .strip_prefix(&session.url)
        .is_some_and(|path| comic::resource(path).is_ok_and(|canonical| canonical == path));
    if !valid_path
        || Some(session.token.as_str()) != token
        || scope.strip_suffix(":cover") != Some(&session.scope())
    {
        return Err(FAILURE.into());
    }
    let key: [u8; 32] = Sha256::digest(format!("{scope}:{url}")).into();
    let state = &core.services.covers;
    // Coalesce identical requests without retaining detached downloads when
    // the browser cancels its last subscription.
    let _guard = lock(core, &key).await;
    let epoch = generation(core);
    let bytes = if let Some((saved, _)) = read(core, key).await {
        saved
    } else {
        let permit = state
            .permits
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| FAILURE)?;
        if !super::active_media(core, scope).await {
            return Err(FAILURE.into());
        }
        let plan = super::Service::Comic.plan(core, &session).await?;
        let path = url.strip_prefix(&session.url).ok_or(FAILURE)?;
        let token = &session.token;
        let response = plan
            .run(
                core,
                true,
                |base| async move {
                    if !super::active_media(core, scope).await {
                        return Err(false);
                    }
                    let request = core
                        .http
                        .get(format!("{base}{path}"))
                        .bearer_auth(token)
                        .header("Accept", "image/jpeg,image/png,image/webp,image/gif");
                    let reply = timeout(IDLE, request.send())
                        .await
                        .map_err(|_| true)?
                        .map_err(|_| true)?;
                    match reply.status().as_u16() {
                        200 => Ok(reply),
                        408 | 429 | 500..=599 => Err(true),
                        _ => Err(false),
                    }
                },
                |r| matches!(r, Err(true)),
            )
            .await
            .map_err(|_| FAILURE)?;
        let bytes = download(response, permit).await.ok_or(FAILURE)?;
        if !super::active_media(core, scope).await {
            return Err(FAILURE.into());
        }
        save(core, key, Bytes::copy_from_slice(&bytes), TTL_MS, epoch).await;
        bytes
    };
    if !super::active_media(core, scope).await {
        return Err(FAILURE.into());
    }
    Ok(("image/jpeg".into(), bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_single_entity_tags_can_be_replayed() {
        assert!(valid_etag("\"v1\""));
        assert!(valid_etag("W/\"v1,2\""));
        for tag in ["*", "unquoted", "\"a\", \"b\"", "\"a\r\nb\"", "W/*"] {
            assert!(!valid_etag(tag));
        }
        assert!(!valid_etag(&format!("\"{}\"", "a".repeat(511))));
    }

    #[tokio::test]
    async fn conditional_images_are_never_fresh_and_share_eviction_with_legacy_clients() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().into()).unwrap();
        let key = [17; 32];
        let mut buffer = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(10, 10)
            .write_to(&mut buffer, image::ImageFormat::Jpeg)
            .unwrap();
        let image = Bytes::from(buffer.into_inner());
        let tag = Validator {
            target: [22; 32],
            etag: "W/\"v1\"".into(),
        };
        let epoch = generation(&core);
        let save_copy = || save_conditional(&core, key, image.clone(), tag.clone(), epoch);
        save_copy().await;
        assert!(read(&core, key).await.is_none());
        let (bytes, stored) = read_conditional(&core, key).await.unwrap();
        let stored = stored.unwrap();
        assert_eq!(bytes.as_slice(), image.as_ref());
        assert_eq!(stored.etag, tag.etag);
        assert_eq!(stored.target, tag.target);
        let legacy = Connection::open(dir.path().join("voice-comic-covers.sqlite")).unwrap();
        legacy
            .execute("UPDATE cover_validators SET target=zeroblob(32)", [])
            .unwrap();
        assert!(read_conditional(&core, key).await.is_none());
        legacy.execute("DELETE FROM covers", []).unwrap();
        let count = || {
            legacy
                .query_row("SELECT count(*) FROM cover_validators", [], |r| {
                    r.get::<_, u64>(0)
                })
                .unwrap()
        };
        assert_eq!(count(), 0);
        save_copy().await;
        assert_eq!(count(), 1);
        discard(&core, key, epoch).await;
        assert_eq!(count(), 0);
        save_copy().await;
        assert_eq!(count(), 1);
        clear(&core).await.unwrap();
        save_copy().await;
        assert_eq!(count(), 0);
    }

    #[test]
    fn compressed_length_is_not_the_decode_budget() {
        let mut png = Cursor::new(Vec::new());
        image::DynamicImage::new_rgba16(160, 100)
            .write_to(&mut png, ImageFormat::Png)
            .unwrap();
        let bytes = png.into_inner();
        assert!(bytes.len() < 32_000);
        assert!(limited_reader(&bytes, ImageFormat::Png, 32_000)
            .decode()
            .is_err());
        assert!(thumbnail(bytes, ImageFormat::Png).is_some());
        let mut jpeg = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(2048, 1024)
            .write_to(&mut jpeg, ImageFormat::Jpeg)
            .unwrap();
        let mut bytes = jpeg.into_inner();
        assert!(!complete(&bytes[..bytes.len() - 1], ImageFormat::Jpeg));
        bytes.extend([0, 0, 0, 0]);
        let small = thumbnail(bytes, ImageFormat::Jpeg).unwrap();
        assert_eq!(image::load_from_memory(&small).unwrap().width(), 960);
    }

    #[tokio::test]
    async fn clearing_covers_rejects_late_downloads_and_corrupt_content() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().into()).unwrap();
        let key = [7; 32];
        let mut buffer = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(10, 10)
            .write_to(&mut buffer, ImageFormat::Jpeg)
            .unwrap();
        let image = Bytes::from(buffer.into_inner());
        let started = generation(&core);
        clear(&core).await.unwrap();
        save(&core, key, image.clone(), TTL_MS, started).await;
        assert!(read(&core, key).await.is_none());
        save(&core, key, image, 90_000, generation(&core)).await;
        assert!(read(&core, key).await.unwrap().1 <= 90_000);
        core.services
            .covers
            .entries
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .execute("UPDATE covers SET digest=zeroblob(32)", [])
            .unwrap();
        assert!(read(&core, key).await.is_none());
    }

    #[tokio::test]
    async fn cover_replacement_expiry_and_rollback_keep_the_counter_exact() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().into()).unwrap();
        for (key, size) in [(0, 100), (0, 20), (1, 30)] {
            save(
                &core,
                [key; 32],
                vec![0; size].into(),
                TTL_MS,
                generation(&core),
            )
            .await;
        }
        {
            let guard = core.services.covers.entries.lock().unwrap();
            let db = guard.as_ref().unwrap();
            db.execute_batch("BEGIN; DELETE FROM covers; ROLLBACK;")
                .unwrap();
            assert_eq!(
                db.query_row("SELECT bytes FROM cover_usage", [], |r| r
                    .get::<_, usize>(0))
                    .unwrap(),
                50
            );
            db.execute(
                "UPDATE covers SET created=0 WHERE id=?1",
                [[1u8; 32].as_slice()],
            )
            .unwrap();
        }
        save(&core, [2; 32], vec![0; 4].into(), TTL_MS, generation(&core)).await;
        let guard = core.services.covers.entries.lock().unwrap();
        assert_eq!(
            guard
                .as_ref()
                .unwrap()
                .query_row("SELECT bytes FROM cover_usage", [], |r| r
                    .get::<_, usize>(0))
                .unwrap(),
            24
        );
    }
}
