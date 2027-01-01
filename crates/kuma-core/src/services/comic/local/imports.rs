//! Mobile owns only the copy in its app-private random import batch. A
//! desktop grant, or the original folder chosen on mobile, is never removed.
use super::{catalog, library, scan, store, Core};
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

const INVALID: &str = "无法核对漫画导入副本，未执行操作。";

fn storage(core: &Core) -> Result<PathBuf, String> {
    Ok(library::canonical(&core.data_dir)
        .map_err(|_| INVALID)?
        .join("comic-imports"))
}

fn batch(path: &Path) -> Option<&Path> {
    let batch = path.parent()?;
    let name = batch.file_name()?.to_str()?;
    (batch.parent()?.file_name()? == "comic-imports"
        && name.len() == 32
        && name.bytes().all(|b| b.is_ascii_hexdigit()))
    .then_some(batch)
}

pub(super) fn verify(core: &Core, path: &Path) -> Result<(), String> {
    let dir = batch(path).ok_or(INVALID)?;
    if dir.parent() != Some(storage(core)?.as_path())
        || !library::is_bound_path(path)
        || !path.is_dir()
    {
        return Err(INVALID.into());
    }
    Ok(())
}

// Equality by filename alone would discard a revised or translated edition.
// Compare bytes only on an apparent repeated import of the very same folder.
fn identical(a: &Path, b: &Path, depth: usize) -> io::Result<bool> {
    if depth > scan::MAX_DEPTH || !library::is_bound_path(a) || !library::is_bound_path(b) {
        return Ok(false);
    }
    let entries = fs::read_dir(a)?.collect::<io::Result<Vec<_>>>()?;
    if entries.len() != fs::read_dir(b)?.count() {
        return Ok(false);
    }
    for entry in entries {
        let left = entry.path();
        let right = b.join(entry.file_name());
        let kind = entry.file_type()?;
        let other = fs::symlink_metadata(&right)?;
        if kind.is_dir() {
            if !other.is_dir() || !identical(&left, &right, depth + 1)? {
                return Ok(false);
            }
        } else {
            let size = entry.metadata()?.len();
            if !kind.is_file() || !other.is_file() || size != other.len() {
                return Ok(false);
            }
            let mut left = fs::File::open(left)?;
            let mut right = fs::File::open(right)?;
            let mut first = vec![0; 64 * 1024];
            let mut second = vec![0; first.len()];
            loop {
                let count = left.read(&mut first)?;
                if count == 0 {
                    break;
                }
                right.read_exact(&mut second[..count])?;
                if first[..count] != second[..count] {
                    return Ok(false);
                }
            }
        }
    }
    Ok(true)
}

pub(super) fn check_duplicate(core: &Core, path: &Path) -> Result<(), String> {
    verify(core, path)?;
    let roots = store::directories(&*catalog(core)?, None)?;
    if roots.iter().any(|(_, old, _)| old == path) {
        return Ok(());
    }
    for (_, old, imported) in roots {
        if imported
            && old != path
            && old.file_name() == path.file_name()
            && verify(core, &old).is_ok()
            && identical(path, &old, 0).unwrap_or(false)
        {
            return Err("这个漫画文件夹已经导入。".into());
        }
    }
    Ok(())
}

pub(super) fn remove(core: &Core, path: &Path) -> Result<(), String> {
    if fs::symlink_metadata(path).is_err_and(|e| e.kind() == io::ErrorKind::NotFound) {
        return Ok(());
    }
    verify(core, path)?;
    let dir = batch(path).ok_or(INVALID)?;
    fs::remove_dir_all(path).map_err(|_| "无法清理漫画导入副本，请重试。")?;
    let _ = fs::remove_dir(dir);
    Ok(())
}

// On iOS an upgrade can move the app's entire data container. Resolve only
// private copies that exist at the same batch and name under the new grant.
#[cfg(any(target_os = "ios", test))]
pub(crate) fn restore(core: &Core) -> Result<(), String> {
    let base = storage(core)?;
    let roots = store::directories(&*catalog(core)?, None)?;
    let mut moves = Vec::new();
    for (id, old, imported) in roots {
        if !imported || old.starts_with(&base) {
            continue;
        }
        let Some(batch) = batch(&old).and_then(Path::file_name) else {
            continue;
        };
        let Some(name) = old.file_name() else {
            continue;
        };
        let path = base.join(batch).join(name);
        if verify(core, &path).is_ok() {
            moves.push((id, old, path));
        }
    }
    if moves.is_empty() {
        return Ok(());
    }
    let mut db = catalog(core)?;
    let tx = db.transaction().map_err(|_| super::UNAVAILABLE)?;
    for (id, old, path) in moves {
        let path = path.to_str().ok_or(INVALID)?;
        tx.execute(
            "UPDATE local_comic_roots SET path=? WHERE id=? AND imported=1 AND path=?",
            rusqlite::params![path, id, old.to_str()],
        )
        .map_err(|_| super::UNAVAILABLE)?;
        tx.execute(
            "UPDATE local_comic_files SET path=?||'/'||relative_path WHERE root_id=?",
            rusqlite::params![path, id],
        )
        .map_err(|_| super::UNAVAILABLE)?;
    }
    tx.commit().map_err(|_| super::UNAVAILABLE.into())
}
