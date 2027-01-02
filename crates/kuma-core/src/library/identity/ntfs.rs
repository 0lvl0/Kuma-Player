//! NTFS may give a renamed file the creation time of a recently vacated
//! destination. Keep full identities on disk, and only reconcile a change
//! of birth time for an unambiguous move on a verified local NTFS volume.
use super::*;
use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
use windows_sys::Win32::Storage::FileSystem::{
    GetVolumeInformationByHandleW, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_READ_ATTRIBUTES,
};

pub(super) fn volume(path: &Path) -> Option<String> {
    if windows_source(path)?.as_str() != "disk" {
        return None;
    }
    let dir = fs::File::options()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()?;
    let mut name = [0u16; 32];
    let mut serial = 0;
    // SAFETY: dir owns the handle. Both output buffers are live for the call.
    let ok = unsafe {
        GetVolumeInformationByHandleW(
            dir.as_raw_handle(),
            std::ptr::null_mut(),
            0,
            &mut serial,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            name.as_mut_ptr(),
            name.len() as u32,
        )
    };
    (ok != 0 && serial != 0 && name[..5].iter().copied().eq("NTFS\0".encode_utf16()))
        .then(|| format!("win::{serial}:"))
}

// The prefix contains the volume and both halves of the file index. Include
// the final separator to avoid matching a decimal prefix of another index.
fn bounds(volume: Option<&str>, key: &str) -> Option<(String, String)> {
    let volume = volume?;
    let file = key.strip_prefix(volume)?;
    let (high, rest) = file.split_once(':')?;
    let (low, _) = rest.split_once(':')?;
    let prefix = format!("{volume}{high}:{low}");
    Some((format!("{prefix}:"), format!("{prefix};")))
}

pub(super) fn moved_file(
    db: &Connection,
    entry: &files::Entry<'_>,
    volume: Option<&str>,
) -> Fallible<Option<String>> {
    if entry.kind != "single_file" {
        return Ok(None);
    }
    let file = &entry.files[0];
    let Some((lo, hi)) = file.identity.as_deref().and_then(|key| bounds(volume, key)) else {
        return Ok(None);
    };
    // This also runs for a brand new file. Start with the indexed token range,
    // never all works in a potentially large root.
    let mut query = db.prepare_cached(
        "SELECT i.token FROM local_work_identity i INDEXED BY local_work_by_token
         CROSS JOIN works w ON i.work_id=w.id CROSS JOIN media_files m ON m.work_id=w.id
         WHERE i.token>=?1 AND i.token<?2 AND w.root_id=?3 AND w.source_type='local'
           AND w.work_kind='single_file' AND w.work_path<>?4 AND m.type=?5 AND m.size_bytes=?6
           AND EXISTS (SELECT 1 FROM json_each(i.tracks) t
                       WHERE t.key=i.token AND t.value=m.relative_path) LIMIT 2",
    )?;
    let mut rows = query.query(params![
        lo, hi, entry.root, entry.base, file.kind, file.size
    ])?;
    let token = rows.next()?.map(|r| r.get::<_, String>(0)).transpose()?;
    if rows.next()?.is_some() {
        return Err(WORK_CONFLICT.into());
    }
    Ok(token)
}

// Re-key the in-memory old manifest only. This lets the normal position,
// nested-root conflict and queue logic use the new, complete identity.
pub(super) fn match_tracks(
    db: &Connection,
    entry: &files::Entry<'_>,
    work: u64,
    volume: Option<&str>,
    mut previous: Tracks,
    current: &Tracks,
) -> Fallible<Tracks> {
    for file in entry.files {
        let Some(key) = &file.identity else { continue };
        if previous.contains_key(key) || current.get(key).is_none_or(Option::is_none) {
            continue;
        }
        let Some(range) = bounds(volume, key) else {
            continue;
        };
        let mut candidates = previous.range(range.0.clone()..range.1.clone());
        let Some((old, Some(relative))) = candidates.next() else {
            continue;
        };
        if relative == &file.relative
            || candidates.next().is_some()
            || current.range(range.0..range.1).nth(1).is_some()
            || !db
                .prepare_cached(
                    "SELECT 1 FROM media_files
                WHERE work_id=? AND relative_path=? AND type=? AND size_bytes=?",
                )?
                .exists(params![work, relative, file.kind, file.size])?
        {
            continue;
        }
        let old = old.clone();
        if let Some(path) = previous.remove(&old) {
            previous.insert(key.clone(), path);
        }
    }
    Ok(previous)
}
