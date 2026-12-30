//! Local and remote JPEG card previews. Detail views and gallery routes always read the
//! original. Keep a small memory-only cache, never write below a library root.
use axum::body::Bytes;
use image::{codecs::jpeg::JpegEncoder, metadata::Orientation, DynamicImage, ImageEncoder};
use jpeg_decoder::{Decoder, PixelFormat};
use std::{
    collections::VecDeque,
    fs::File,
    io::{BufReader, Read},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};
use tokio::sync::Semaphore;

const MAX_FILE: u64 = 24 << 20;
const MOBILE: bool = cfg!(any(target_os = "ios", target_os = "android"));
pub(super) const MAX_CACHE: usize = if MOBILE { 8 << 20 } else { 16 << 20 };
const EDGE: u16 = 560;

#[derive(PartialEq)]
pub(super) enum Key {
    Local(PathBuf, SystemTime, u64),
    Remote(String),
}

#[derive(Default)]
struct Store {
    items: VecDeque<(Key, Bytes, Instant)>,
    bytes: usize,
    cleared_at: Option<Instant>,
}

impl Store {
    fn find(&mut self, key: &Key, ttl: Duration) -> Option<Bytes> {
        let pos = self.items.iter().position(|(k, _, _)| k == key)?;
        let item = self.items.remove(pos)?;
        if item.2.elapsed() > ttl {
            self.bytes -= item.1.len();
            return None;
        }
        let result = item.1.clone();
        self.items.push_back(item);
        Some(result)
    }
    fn add(&mut self, key: Key, value: Bytes, started: Instant) {
        let size = value.len();
        // A pending preview must still serve the current reader, but a late
        // decode must not refill the cache just freed by a memory warning.
        if size > MAX_CACHE || self.cleared_at.is_some_and(|at| started <= at) {
            return;
        }
        if let Some(pos) = self.items.iter().position(|(k, _, _)| *k == key) {
            self.bytes -= self.items.remove(pos).unwrap().1.len();
        }
        while self.bytes + size > MAX_CACHE || self.items.len() >= 256 {
            let Some((_, old, _)) = self.items.pop_front() else {
                break;
            };
            self.bytes -= old.len();
        }
        self.items.push_back((key, value, started));
        self.bytes += size;
    }
}

pub(super) struct Thumbnails {
    items: Arc<Mutex<Store>>,
    slots: Arc<Semaphore>,
}
impl Default for Thumbnails {
    fn default() -> Self {
        Self {
            items: Default::default(),
            slots: Arc::new(Semaphore::new(if MOBILE { 2 } else { 4 })),
        }
    }
}

impl Thumbnails {
    pub(super) fn stats(&self) -> (usize, usize) {
        let items = self
            .items
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        (items.items.len(), items.bytes)
    }
    pub(super) fn clear(&self) {
        if let Ok(mut items) = self.items.lock() {
            *items = Store {
                cleared_at: Some(Instant::now()),
                ..Default::default()
            };
        }
    }
    pub(super) fn get(&self, key: &Key, ttl: Duration) -> Option<Bytes> {
        self.items.lock().ok()?.find(key, ttl)
    }
    pub(super) fn save(&self, key: Key, data: Bytes, started: Instant) {
        if let Ok(mut items) = self.items.lock() {
            items.add(key, data, started);
        }
    }
    pub(super) async fn acquire(&self) -> Option<tokio::sync::OwnedSemaphorePermit> {
        self.slots.clone().acquire_owned().await.ok()
    }
    pub async fn preview(&self, path: PathBuf) -> Option<Bytes> {
        let started = Instant::now();
        let permit = self.acquire().await?;
        let items = self.items.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let file = File::open(&path).ok()?;
            let meta = file.metadata().ok()?;
            if !meta.is_file() || meta.len() > MAX_FILE {
                return None;
            }
            let key = Key::Local(path, meta.modified().ok()?, meta.len());
            if let Some(saved) = items.lock().ok()?.find(&key, Duration::MAX) {
                return Some(saved);
            }
            // Most cover art fits in a single small read. Reuse the original
            // bytes if no reduction is needed, particularly for network mounts.
            let bytes = if meta.len() <= 512 * 1024 {
                let mut encoded = Vec::with_capacity(meta.len() as usize);
                file.take(meta.len() + 1).read_to_end(&mut encoded).ok()?;
                if encoded.len() as u64 != meta.len() || !encoded.starts_with(&[0xff, 0xd8]) {
                    return None;
                }
                decode(encoded.as_slice()).unwrap_or_else(|| Bytes::from(encoded))
            } else {
                decode(BufReader::with_capacity(65536, file.take(MAX_FILE)))?
            };
            items.lock().ok()?.add(key, bytes.clone(), started);
            Some(bytes)
        })
        .await
        .ok()
        .flatten()
    }
}

pub(super) fn decode(input: impl Read) -> Option<Bytes> {
    let (cover, profile) = scaled_jpeg(input, EDGE)?;
    let mut bytes = vec![];
    let mut encoder = JpegEncoder::new_with_quality(&mut bytes, 88);
    if let Some(profile) = profile {
        if profile.len() > 512 * 1024 {
            return None;
        }
        encoder.set_icc_profile(profile).ok()?;
    }
    encoder.encode_image(&cover).ok()?;
    Some(bytes.into())
}

pub(crate) fn scaled_jpeg(input: impl Read, edge: u16) -> Option<(DynamicImage, Option<Vec<u8>>)> {
    let mut decoder = Decoder::new(input);
    decoder.set_max_decoding_buffer_size(12 << 20);
    decoder.read_info().ok()?;
    let info = decoder.info()?;
    let pixels = u64::from(info.width) * u64::from(info.height);
    // Progressive scans keep full-resolution coefficients even if the
    // inverse DCT is scaled. Keep these out of the large-image path.
    if info.width.max(info.height) < edge * 2
        || pixels > 48_000_000
        || (info.coding_process != jpeg_decoder::CodingProcess::DctSequential && pixels > 8_000_000)
    {
        return None;
    }
    // Scale during inverse DCT to avoid expanding the entire original first.
    let (w, h) = decoder.scale(edge, edge).ok()?;
    if u64::from(w) * u64::from(h) > (4 * u64::from(edge).pow(2)).max(2_000_000) {
        return None;
    }
    let pixels = decoder.decode().ok()?;
    let mut cover = match info.pixel_format {
        PixelFormat::RGB24 => {
            DynamicImage::ImageRgb8(image::RgbImage::from_raw(w.into(), h.into(), pixels)?)
        }
        PixelFormat::L8 => {
            DynamicImage::ImageLuma8(image::GrayImage::from_raw(w.into(), h.into(), pixels)?)
        }
        _ => return None,
    };
    if let Some(orientation) = decoder.exif_data().and_then(Orientation::from_exif_chunk) {
        cover.apply_orientation(orientation);
    }
    Some((cover, decoder.icc_profile()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn memory_warnings_do_not_retain_late_previews() {
        let thumbnails = Thumbnails::default();
        let started = Instant::now();
        let add = |at| thumbnails.save(Key::Remote("x".into()), Bytes::from_static(b"jpeg"), at);
        add(started);
        assert_eq!(thumbnails.stats(), (1, 4));
        thumbnails.clear();
        add(started);
        assert_eq!(thumbnails.stats(), (0, 0));
        add(Instant::now() + Duration::from_millis(1));
        assert_eq!(thumbnails.stats(), (1, 4));
    }
    #[tokio::test]
    async fn small_images_pass_through_and_large_jpegs_keep_their_aspect_ratio() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("test.jpg");
        let previews = Thumbnails::default();
        std::fs::write(&file, b"corrupt").unwrap();
        assert!(previews.preview(file.clone()).await.is_none());
        DynamicImage::new_rgb8(180, 120).save(&file).unwrap();
        assert_eq!(
            &previews.preview(file.clone()).await.unwrap()[..],
            std::fs::read(&file).unwrap()
        );
        DynamicImage::new_rgb8(1200, 800).save(&file).unwrap();
        let before = std::fs::read(&file).unwrap();
        let jpeg = previews.preview(file.clone()).await.unwrap();
        assert_eq!(
            &jpeg[..],
            &previews.preview(file.clone()).await.unwrap()[..]
        );
        assert_eq!(std::fs::read(&file).unwrap(), before);
        use image::GenericImageView;
        assert_eq!(
            image::load_from_memory(&jpeg).unwrap().dimensions(),
            (600, 400)
        );
        std::fs::write(&file, b"updated").unwrap();
        assert!(previews.preview(file).await.is_none());
    }
}

#[cfg(test)]
#[test]
fn remote_items_share_the_byte_budget_and_expire_without_sliding() {
    let mut store = Store::default();
    let key = |i: usize| Key::Remote(i.to_string());
    let now = Instant::now();
    let data = Bytes::from(vec![0; 256 * 1024]);
    for i in 0..1000 {
        store.add(key(i), data.clone(), now);
        assert!(store.bytes <= MAX_CACHE);
    }
    assert!(store.find(&key(0), Duration::MAX).is_none());
    assert!(store.find(&key(999), Duration::MAX).is_some());
    store.add(key(999), data.clone(), now - Duration::from_secs(100));
    assert_eq!(store.bytes, MAX_CACHE);
    assert!(store.find(&key(999), Duration::from_secs(90)).is_none());
    assert_eq!(store.bytes, MAX_CACHE - data.len());
}
