use super::*;
use std::{collections::BTreeMap, env, io, time::SystemTime};

fn validation_roots(root: &Path, samples: &str) -> Fallible<Vec<PathBuf>> {
    let root = scan::canonical(root)?;
    let mut paths = Vec::new();
    for sample in samples.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let path = root.join(sample);
        let outside = || {
            format!("READ_ONLY_LIBRARY_SAMPLE_PATHS must stay inside the library root: {sample}")
        };
        if !path.starts_with(&root) {
            return Err(outside().into());
        }
        // Check the resolved directory as well, including symlinks and junctions.
        let resolved = scan::canonical(&path)?;
        if !resolved.starts_with(&root) {
            return Err(outside().into());
        }
        paths.push(resolved);
    }
    if paths.is_empty() {
        paths.push(root);
    }
    Ok(paths)
}

#[test]
fn samples_default_to_the_root_and_cannot_escape_it() {
    let tmp = tempdir().unwrap();
    let root = tmp.path().join("library");
    let sibling = tmp.path().join("library-copy");
    fs::create_dir_all(root.join("nested/RJ01000155")).unwrap();
    fs::create_dir(root.join("RJ01000154")).unwrap();
    fs::create_dir(&sibling).unwrap();
    let root = scan::canonical(&root).unwrap();
    assert_eq!(
        validation_roots(&root, " , ").unwrap(),
        std::slice::from_ref(&root)
    );
    assert_eq!(
        validation_roots(&root, "RJ01000154, nested/RJ01000155 ").unwrap(),
        [root.join("RJ01000154"), root.join("nested/RJ01000155")]
    );
    assert!(validation_roots(&root, "RJ01000154, ../library-copy").is_err());
    assert!(validation_roots(&root, sibling.to_str().unwrap()).is_err());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(sibling, root.join("alias")).unwrap();
        assert!(validation_roots(&root, "alias").is_err());
    }
}

// Include directories, non-media files and generated artifacts at every depth.
// Avoid reading media contents or following links outside the selected tree.
type Snapshot = BTreeMap<PathBuf, (fs::FileType, u64, SystemTime)>;

fn snapshot(root: &Path) -> io::Result<Snapshot> {
    let mut entries = Snapshot::new();
    let mut pending = vec![root.to_owned()];
    while let Some(path) = pending.pop() {
        let meta = fs::symlink_metadata(&path)?;
        if meta.is_dir() {
            for entry in fs::read_dir(&path)? {
                pending.push(entry?.path());
            }
        }
        entries.insert(path, (meta.file_type(), meta.len(), meta.modified()?));
    }
    Ok(entries)
}

fn check_layout(root: &Path, single: bool, entries: &Snapshot, works: &[Value]) {
    let mut expected = BTreeMap::new();
    for (path, (kind, _, _)) in entries {
        if !kind.is_file() {
            continue;
        }
        let Some(media) = classify(path) else {
            continue;
        };
        if single {
            expected.insert(root.to_owned(), "folder");
        } else if path.parent() != Some(root) {
            let top = path
                .strip_prefix(root)
                .unwrap()
                .components()
                .next()
                .unwrap();
            expected.insert(root.join(top), "folder");
        } else if matches!(media, "audio" | "video") {
            expected.insert(path.clone(), "single_file");
        }
    }
    let code = regex::Regex::new("(?i)RJ[0-9]+").unwrap();
    for work in works {
        let path = Path::new(work["rootPaths"][0].as_str().unwrap());
        assert_eq!(work["sourceType"], "local");
        assert_eq!(expected.remove(path), work["workKind"].as_str(), "{path:?}");
        let rj = code
            .find(path.file_name().unwrap().to_str().unwrap())
            .map(|m| m.as_str().to_ascii_uppercase());
        assert_eq!(work["rjCode"], json!(rj), "{path:?}");
    }
    assert!(expected.is_empty(), "Unindexed works: {expected:?}");
}

#[tokio::test]
async fn scans_without_writing_to_the_library() -> Fallible<()> {
    // Cargo runs tests in the crate directory, npm resolves paths at the repo root.
    let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .unwrap();
    let path =
        env::var_os("READ_ONLY_LIBRARY_PATH").unwrap_or_else(|| "tests/fixtures/library".into());
    let samples = env::var_os("READ_ONLY_LIBRARY_SAMPLE_PATHS").unwrap_or_default();
    let roots = validation_roots(
        &repo.join(path),
        samples.to_str().ok_or("Invalid sample paths")?,
    )?;
    let (_tmp, core, _) = fixture();
    // Install a disconnected notifier before scanning, so RJ codes never start HTTP workers.
    core.scan
        .metadata
        .set(tokio::sync::watch::channel(()).0)
        .unwrap();
    let album = regex::Regex::new("(?i)^RJ[0-9]{6,}")?;
    for root in roots {
        let single = album.is_match(&root.file_name().unwrap_or_default().to_string_lossy());
        let before = snapshot(&root)?;
        let result = scan(&core, &root, if single { 0 } else { 1 }).await;
        let after = snapshot(&root)?;
        assert_eq!(before.len(), after.len(), "Entry count changed in {root:?}");
        for (path, stamp) in &before {
            assert_eq!(after.get(path), Some(stamp), "Entry changed: {path:?}");
        }
        check_layout(&root, single, &before, result["works"].as_array().unwrap());
    }
    Ok(())
}
