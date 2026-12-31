//! A disposable copy of one verified installer per channel. This module cannot
//! discover an update. The caller must first fetch and validate a signed release.
use serde_json::Value;
use std::{
    env::consts::{ARCH, OS},
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

const MAX_PACKAGE: usize = 256 * 1024 * 1024;
const MAX_HEADER: usize = 128 * 1024;
const TTL: Duration = Duration::from_secs(7 * 24 * 60 * 60);

// The app is single-instance. Serialize publication and cleanup per channel,
// but let another operation publish while a large package is being verified.
static CHANNELS: [(&str, Mutex<u64>); 2] = [("stable", Mutex::new(0)), ("beta", Mutex::new(0))];

fn metadata(path: &Path) -> Option<Metadata> {
    let meta = fs::symlink_metadata(path).ok()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Also refuse junctions and other reparse points.
        if meta.file_attributes() & 0x400 != 0 {
            return None;
        }
    }
    (!meta.is_symlink()).then_some(meta)
}

fn directory(root: &Path, create: bool) -> Option<PathBuf> {
    if !root.is_absolute() {
        return None;
    }
    if create {
        fs::create_dir_all(root).ok()?;
    }
    if !metadata(root)?.is_dir() {
        return None;
    }
    let dir = root.join(format!("verified-updates-v1-{OS}-{ARCH}"));
    if create && !dir.exists() {
        #[cfg(unix)]
        let result = {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&dir)
        };
        #[cfg(windows)]
        let result = fs::create_dir(&dir);
        if let Err(error) = result {
            if error.kind() != io::ErrorKind::AlreadyExists {
                return None;
            }
        }
    }
    metadata(&dir)?.is_dir().then_some(dir)
}

// The canonical URL is already determined by select(). Never persist the
// envelope, arbitrary manifest fields, request headers or beta credentials.
fn identity(manifest: &Value) -> Option<(&str, Vec<u8>)> {
    if manifest["platform"] != OS {
        return None;
    }
    let channel = manifest["channel"].as_str()?;
    let signature = manifest["signature"].as_str().filter(|s| !s.is_empty())?;
    let header = serde_json::to_vec(&(
        OS,
        ARCH,
        channel,
        manifest["version"].as_str()?,
        manifest["build"].as_u64()?,
        signature,
    ))
    .ok()?;
    (header.len() <= MAX_HEADER).then_some((channel, header))
}

fn discard(path: &Path) {
    if metadata(path).is_some_and(|m| m.is_file()) {
        let _ = fs::remove_file(path);
    }
}

fn fresh(meta: &Metadata) -> bool {
    meta.len() > 0
        && meta.len() <= (MAX_HEADER + MAX_PACKAGE) as u64
        && meta
            .modified()
            .ok()
            .and_then(|m| m.elapsed().ok())
            .is_some_and(|age| age <= TTL)
}

fn slot(root: &Path, channel: &str, create: bool) -> Option<(PathBuf, &'static Mutex<u64>)> {
    let &(name, ref generation) = CHANNELS.iter().find(|(name, _)| *name == channel)?;
    let dir = directory(root, create)?;
    // Only our four exact filenames can be removed. Skip any active writer.
    for (name, lock) in &CHANNELS {
        if let Ok(_guard) = lock.try_lock() {
            let path = dir.join(format!("{name}.pkg"));
            discard(&path.with_extension("part"));
            if metadata(&path).is_some_and(|meta| !fresh(&meta)) {
                discard(&path);
            }
        }
    }
    Some((dir.join(format!("{name}.pkg")), generation))
}

// Called only after an authoritative "no update" for this channel.
pub(super) fn prune(root: &Path, channel: &str) {
    if let Some((path, lock)) = slot(root, channel, false) {
        if let Ok(mut generation) = lock.lock() {
            *generation = generation.wrapping_add(1);
            discard(&path);
        }
    }
}

fn read_package(mut file: File, header: &[u8]) -> Option<Vec<u8>> {
    let meta = file.metadata().ok()?;
    let size = usize::try_from(meta.len())
        .ok()?
        .checked_sub(header.len())?;
    if !meta.is_file() || !fresh(&meta) || !(1..=MAX_PACKAGE).contains(&size) {
        return None;
    }
    let mut stored = vec![0; header.len()];
    file.read_exact(&mut stored).ok()?;
    if stored != header {
        return None;
    }
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(size).ok()?;
    bytes.resize(size, 0);
    file.read_exact(&mut bytes).ok()?;
    (file.read(&mut [0]).ok()? == 0).then_some(bytes)
}

pub(super) fn load(
    root: &Path,
    manifest: &Value,
    verify: impl FnOnce(&[u8]) -> bool,
) -> Option<Vec<u8>> {
    let (channel, header) = identity(manifest)?;
    let (path, lock) = slot(root, channel, false)?;
    let guard = lock.lock().ok()?;
    let generation = *guard;
    if !metadata(&path)?.is_file() {
        return None;
    }
    let file = File::open(&path).ok()?;
    drop(guard);

    let result = read_package(file, &header).filter(|bytes| verify(bytes));
    if result.is_none() {
        let guard = lock.lock().ok()?;
        if *guard == generation {
            discard(&path);
        }
    }
    result
}

// Only save bytes verified by the updater plugin. A failed write must not
// invalidate an existing good copy or fail an in-memory installation.
pub(super) fn save(root: &Path, manifest: &Value, bytes: &[u8]) -> bool {
    let Some((channel, header)) = identity(manifest) else {
        return false;
    };
    if !(1..=MAX_PACKAGE).contains(&bytes.len()) {
        return false;
    }
    let Some((path, lock)) = slot(root, channel, true) else {
        return false;
    };
    let Ok(mut generation) = lock.lock() else {
        return false;
    };
    let temp = path.with_extension("part");
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let Ok(mut file) = options.open(&temp) else {
        return false;
    };
    let result = (|| -> io::Result<()> {
        file.write_all(&header)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, &path)
    })();
    if result.is_err() {
        discard(&temp);
        return false;
    }
    *generation = generation.wrapping_add(1);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Generation counters model one app instance and one cache root.
    static INSTANCE: Mutex<()> = Mutex::new(());

    fn release(channel: &str) -> Value {
        json!({"platform": OS, "channel": channel, "version": "0.3.0", "build": 10,
            "signature":"test-signature","code":"private-value","notes":"private-value"})
    }

    #[test]
    fn reuses_only_verified_bytes_and_never_persists_credentials() {
        let _app = INSTANCE.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let beta = release("beta");
        assert!(save(root, &beta, b"package"));
        let path = directory(root, false).unwrap().join("beta.pkg");
        assert!(!fs::read_to_string(&path).unwrap().contains("private-value"));
        assert_eq!(load(root, &beta, |b| b == b"package").unwrap(), b"package");
        assert!(load(root, &beta, |_| false).is_none());
        assert!(!path.exists());
        assert!(load(root, &beta, |_| panic!()).is_none());
    }

    #[test]
    fn isolates_channels_and_matches_the_current_signed_release() {
        let _app = INSTANCE.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let beta = release("beta");
        let stable = release("stable");
        assert!(!save(root, &release("../other"), b"invalid"));
        assert!(!save(root, &beta, b""));
        assert!(save(root, &stable, b"stable"));
        for (field, value) in [
            ("version", json!("0.3.1")),
            ("build", json!(11)),
            ("signature", json!("replacement")),
            ("platform", json!("ios")),
        ] {
            assert!(save(root, &beta, b"beta"));
            let mut changed = beta.clone();
            changed[field] = value;
            assert!(load(root, &changed, |_| panic!()).is_none());
        }
        assert_eq!(
            fs::read_dir(directory(root, false).unwrap())
                .unwrap()
                .count(),
            2
        );
        prune(root, "beta");
        assert!(load(root, &beta, |_| panic!()).is_none());
        assert_eq!(load(root, &stable, |_| true).unwrap(), b"stable");
    }

    #[test]
    fn expired_oversized_and_interrupted_writes_are_removed_without_touching_other_files() {
        let _app = INSTANCE.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let beta = release("beta");
        assert!(save(root, &beta, b"old"));
        let cache = directory(root, false).unwrap();
        let path = cache.join("beta.pkg");
        let abandoned = cache.join("stable.part");
        let other = cache.join("other.part");
        fs::write(&abandoned, b"incomplete").unwrap();
        fs::write(&other, b"user file").unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(std::time::SystemTime::now() - TTL - Duration::from_secs(10))
            .unwrap();
        assert!(load(root, &beta, |_| panic!()).is_none());
        assert!(!path.exists() && !abandoned.exists() && other.exists());
        File::create(&path)
            .unwrap()
            .set_len((MAX_HEADER + MAX_PACKAGE + 1) as u64)
            .unwrap();
        assert!(load(root, &beta, |_| panic!()).is_none());
        assert!(!path.exists());
    }

    #[test]
    fn failed_replacement_and_stale_verification_cannot_remove_a_good_copy() {
        let _app = INSTANCE.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let beta = release("beta");
        assert!(save(root, &beta, b"first"));
        let blocked = directory(root, false).unwrap().join("beta.part");
        fs::create_dir(&blocked).unwrap();
        assert!(!save(root, &beta, b"second"));
        fs::remove_dir(&blocked).unwrap();
        assert!(load(root, &beta, |bytes| {
            assert_eq!(bytes, b"first");
            assert!(save(root, &beta, b"third"));
            false
        })
        .is_none());
        assert_eq!(load(root, &beta, |_| true).unwrap(), b"third");
    }

    #[cfg(unix)]
    #[test]
    fn ignores_redirected_cache_directories() {
        let _app = INSTANCE.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let other = root.join("downloads");
        fs::create_dir(&other).unwrap();
        fs::write(other.join("beta.pkg"), b"unrelated").unwrap();
        let target = root.join(format!("verified-updates-v1-{OS}-{ARCH}"));
        std::os::unix::fs::symlink(&other, &target).unwrap();
        assert!(!save(root, &release("beta"), b"package"));
        assert!(load(root, &release("beta"), |_| panic!()).is_none());
        prune(root, "beta");
        assert_eq!(fs::read(other.join("beta.pkg")).unwrap(), b"unrelated");
    }
}
